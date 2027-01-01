import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { type ReactionSnapshot, reactionSnapshot } from "./message-reactions.js";

export const defaultSignature = "— Отправлено ИИ-ассистентом";
export const peerPattern = /^-?[1-9]\d{0,18}$/;
type Rule = { peer: string; read: string; send: string; edit: string; signature: string };
export type EditSnapshot = { messageId: number; original: string; date: number; editDate: number | null };
export type MediaSnapshot = { uploadId: string; name: string; size: number; photo: boolean };
type Approval = { edit?: EditSnapshot; media?: MediaSnapshot; reaction?: ReactionSnapshot };
type Pending = { id: string; peer: string; body: string; expires: number };
const supportedApproval =
  "(id GLOB 'approval2:*' OR id GLOB 'approval3-edit:*' OR id GLOB 'approval3-media:*' OR id GLOB 'approval4-reaction:*')";

export function migrateAcl(db: Database) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS chat_rules (
 scope TEXT NOT NULL, peer TEXT NOT NULL, read TEXT NOT NULL, send TEXT NOT NULL,
 signature TEXT NOT NULL, edit TEXT NOT NULL DEFAULT 'inherit', PRIMARY KEY(scope,peer));
 CREATE TABLE IF NOT EXISTS chat_revision(scope TEXT PRIMARY KEY, rev INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_pending(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL, attachment TEXT NOT NULL,
 peer TEXT NOT NULL,body TEXT NOT NULL,expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS pending_expiry ON chat_pending(expires);
 `);
  const columns = db.query("PRAGMA table_info(chat_rules)").all() as { name: string }[];
  if (!columns.some((column) => column.name === "edit")) {
    db.exec("ALTER TABLE chat_rules ADD COLUMN edit TEXT NOT NULL DEFAULT 'inherit'");
    db.run("UPDATE chat_rules SET edit='deny' WHERE peer=''");
  }
}

export class ChatAcl {
  readonly db: Database;
  readonly scope: string;
  readonly attachment: string;
  constructor(db: Database, owner: string, telegramId: string, attachment: string) {
    if (!owner || !attachment || !/^[1-9]\d+$/.test(telegramId)) throw Error("Missing account");
    this.db = db;
    this.scope = JSON.stringify([owner, telegramId]);
    this.attachment = attachment;
  }
  revision() {
    return (
      (this.db.query("SELECT rev FROM chat_revision WHERE scope=?").get(this.scope) as { rev: number } | null)?.rev ?? 0
    );
  }
  rules() {
    return this.db
      .query("SELECT peer,read,send,edit,signature FROM chat_rules WHERE scope=? ORDER BY peer")
      .all(this.scope) as Rule[];
  }
  policy(peer: string) {
    if (!peerPattern.test(peer)) throw Error("Invalid peer");
    const rows = this.db
      .query("SELECT peer,read,send,edit,signature FROM chat_rules WHERE scope=? AND peer IN ('',?)")
      .all(this.scope, peer) as Rule[];
    const global = rows.find((r) => !r.peer) ?? {
      read: "allow",
      send: "ask",
      edit: "deny",
      signature: defaultSignature,
    };
    const rule = rows.find((r) => r.peer === peer);
    const read = (!rule || rule.read === "inherit" ? global.read : rule.read) === "allow";
    const send = !rule || rule.send === "inherit" ? global.send : rule.send;
    const edit = !rule || rule.edit === "inherit" ? global.edit : rule.edit;
    return {
      read,
      send: read && (send === "allow" || send === "ask") ? send : "deny",
      edit: read && (edit === "allow" || edit === "ask") ? edit : "deny",
      signature: global.signature,
    };
  }
  save({ peer, read, send, edit = peer ? "inherit" : "deny", signature }: Omit<Rule, "edit"> & { edit?: string }) {
    if (peer && !peerPattern.test(peer)) throw Error("Invalid peer");
    if (
      !["allow", "deny", ...(peer ? ["inherit"] : [])].includes(read) ||
      !["allow", "deny", "ask", ...(peer ? ["inherit"] : [])].includes(send) ||
      !["allow", "deny", "ask", ...(peer ? ["inherit"] : [])].includes(edit)
    )
      throw Error("Invalid mode");
    signature = peer ? "" : signature.trim();
    if (!peer && (!/[\p{L}\p{N}\p{S}]/u.test(signature) || signature.length > 180 || /[\p{Cc}\p{Cf}]/u.test(signature)))
      throw Error("Invalid signature");
    this.db.transaction(() => {
      if (read === "inherit" && send === "inherit" && edit === "inherit")
        this.db.run("DELETE FROM chat_rules WHERE scope=? AND peer=?", [this.scope, peer]);
      else
        this.db.run("INSERT OR REPLACE INTO chat_rules (scope,peer,read,send,signature,edit) VALUES (?,?,?,?,?,?)", [
          this.scope,
          peer,
          read,
          send,
          signature,
          edit,
        ]);
      this.db.run("INSERT INTO chat_revision VALUES (?,1) ON CONFLICT(scope) DO UPDATE SET rev=rev+1", [this.scope]);
      this.db.run("DELETE FROM chat_pending WHERE scope=?", [this.scope]);
    })();
  }
  request(peer: string, text: string, details: Approval = {}) {
    const { edit, media, reaction } = details;
    if ([edit, media, reaction].filter(Boolean).length > 1) throw Error("Ambiguous approval");
    const prefix = reaction ? "approval4-reaction" : edit ? "approval3-edit" : media ? "approval3-media" : "approval2";
    this.db.transaction(() => {
      this.db.run("DELETE FROM chat_pending WHERE expires<=?", [Date.now()]);
      if (this.policy(peer)[edit ? "edit" : "send"] !== "ask" || this.pending().length >= 20)
        throw Error("Cannot queue");
      this.db.run("INSERT INTO chat_pending VALUES(?,?,?,?,?,?)", [
        `${prefix}:${randomUUID()}`,
        this.scope,
        this.attachment,
        peer,
        encryptSecret(JSON.stringify({ text, edit, media, reaction })),
        Date.now() + 300000,
      ]);
    })();
  }
  pending() {
    const rows = this.db
      .query(
        `SELECT id,peer,body,expires FROM chat_pending WHERE scope=? AND attachment=? AND expires>? AND ${supportedApproval} ORDER BY expires`,
      )
      .all(this.scope, this.attachment, Date.now()) as Pending[];
    return rows.flatMap((r) => {
      try {
        const decoded = pendingBody(r.id, r.body);
        return [
          {
            ...r,
            body: decoded.text,
            ...(decoded.edit && { edit: decoded.edit }),
            ...(decoded.media && { media: decoded.media }),
            ...(decoded.reaction && { reaction: decoded.reaction }),
          },
        ];
      } catch {
        return [];
      } // An unreadable row must never block other approvals.
    });
  }
  take(id: string) {
    const row = this.db
      .query(
        `DELETE FROM chat_pending WHERE id=? AND ${supportedApproval} AND scope=? AND attachment=? AND expires>? RETURNING peer,body`,
      )
      .get(id, this.scope, this.attachment, Date.now()) as Pending | null;
    if (!row) throw Error("Invalid request");
    const decoded = pendingBody(id, row.body);
    if (this.policy(row.peer)[decoded.edit ? "edit" : "send"] !== "ask") throw Error("Invalid request");
    return { peer: row.peer, ...decoded };
  }
}

// Wrap before encryptSecret, whose no-key path passes through plaintext.
// Legacy unframed requests expire within five minutes and cannot be approved.
function pendingBody(id: string, body: string): { text: string } & Approval {
  const decoded = JSON.parse(decryptSecret(body));
  if (typeof decoded?.text !== "string") throw Error("Invalid approval");
  if (id.startsWith("approval4-reaction:")) {
    if (decoded.text !== "" || decoded.edit !== undefined || decoded.media !== undefined)
      throw Error("Invalid reaction approval");
    return { text: "", reaction: reactionSnapshot.parse(decoded.reaction) };
  }
  if (decoded.reaction !== undefined) throw Error("Unexpected reaction");
  if (id.startsWith("approval2:") && decoded.edit === undefined && decoded.media === undefined)
    return { text: decoded.text };
  if (id.startsWith("approval3-media:")) {
    const media = decoded.media;
    if (
      decoded.edit !== undefined ||
      !media ||
      !/^upl_[a-f0-9]{32}$/.test(media.uploadId) ||
      typeof media.name !== "string" ||
      !Number.isSafeInteger(media.size) ||
      media.size <= 0 ||
      typeof media.photo !== "boolean"
    )
      throw Error("Invalid media approval");
    return { text: decoded.text, media };
  }
  const edit = decoded.edit;
  if (
    !id.startsWith("approval3-edit:") ||
    !edit ||
    !Number.isSafeInteger(edit.messageId) ||
    edit.messageId <= 0 ||
    typeof edit.original !== "string" ||
    !Number.isSafeInteger(edit.date) ||
    (edit.editDate !== null && !Number.isSafeInteger(edit.editDate))
  )
    throw Error("Invalid edit approval");
  return { text: decoded.text, edit };
}
