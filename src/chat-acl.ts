import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { decryptSecret, encryptSecret } from "./crypto.js";

export const defaultSignature = "— Отправлено ИИ-ассистентом";
export const peerPattern = /^-?[1-9]\d{0,18}$/;
type Rule = { peer: string; read: string; send: string; signature: string };
type Pending = { id: string; peer: string; body: string; expires: number };

export function migrateAcl(db: Database) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS chat_rules (
 scope TEXT NOT NULL, peer TEXT NOT NULL, read TEXT NOT NULL, send TEXT NOT NULL,
 signature TEXT NOT NULL, PRIMARY KEY(scope,peer));
 CREATE TABLE IF NOT EXISTS chat_revision(scope TEXT PRIMARY KEY, rev INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS chat_pending(
 id TEXT PRIMARY KEY,scope TEXT NOT NULL, attachment TEXT NOT NULL,
 peer TEXT NOT NULL,body TEXT NOT NULL,expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS pending_expiry ON chat_pending(expires);
 `);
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
      .query("SELECT peer,read,send,signature FROM chat_rules WHERE scope=? ORDER BY peer")
      .all(this.scope) as Rule[];
  }
  policy(peer: string) {
    if (!peerPattern.test(peer)) throw Error("Invalid peer");
    const rows = this.db
      .query("SELECT peer,read,send,signature FROM chat_rules WHERE scope=? AND peer IN ('',?)")
      .all(this.scope, peer) as Rule[];
    const global = rows.find((r) => !r.peer) ?? { read: "allow", send: "ask", signature: defaultSignature };
    const rule = rows.find((r) => r.peer === peer);
    const read = (!rule || rule.read === "inherit" ? global.read : rule.read) === "allow";
    const send = !rule || rule.send === "inherit" ? global.send : rule.send;
    return {
      read,
      explicitDeny: rule?.read === "deny",
      send: read && (send === "allow" || send === "ask") ? send : "deny",
      signature: global.signature,
    };
  }
  save({ peer, read, send, signature }: Rule) {
    if (peer && !peerPattern.test(peer)) throw Error("Invalid peer");
    if (
      !["allow", "deny", ...(peer ? ["inherit"] : [])].includes(read) ||
      !["allow", "deny", "ask", ...(peer ? ["inherit"] : [])].includes(send)
    )
      throw Error("Invalid mode");
    signature = peer ? "" : signature.trim();
    if (!peer && (!/[\p{L}\p{N}\p{S}]/u.test(signature) || signature.length > 180 || /[\p{Cc}\p{Cf}]/u.test(signature)))
      throw Error("Invalid signature");
    this.db.transaction(() => {
      if (read === "inherit" && send === "inherit")
        this.db.run("DELETE FROM chat_rules WHERE scope=? AND peer=?", [this.scope, peer]);
      else
        this.db.run("INSERT OR REPLACE INTO chat_rules VALUES (?,?,?,?,?)", [this.scope, peer, read, send, signature]);
      this.db.run("INSERT INTO chat_revision VALUES (?,1) ON CONFLICT(scope) DO UPDATE SET rev=rev+1", [this.scope]);
      this.db.run("DELETE FROM chat_pending WHERE scope=?", [this.scope]);
    })();
  }
  request(peer: string, text: string) {
    this.db.transaction(() => {
      this.db.run("DELETE FROM chat_pending WHERE expires<=?", [Date.now()]);
      if (this.policy(peer).send !== "ask" || this.pending().length >= 20) throw Error("Cannot queue");
      this.db.run("INSERT INTO chat_pending VALUES(?,?,?,?,?,?)", [
        `approval2:${randomUUID()}`,
        this.scope,
        this.attachment,
        peer,
        encryptSecret(JSON.stringify({ text })),
        Date.now() + 300000,
      ]);
    })();
  }
  pending() {
    const rows = this.db
      .query(
        "SELECT id,peer,body,expires FROM chat_pending WHERE scope=? AND attachment=? AND expires>? AND id GLOB 'approval2:*' ORDER BY expires",
      )
      .all(this.scope, this.attachment, Date.now()) as Pending[];
    return rows.flatMap((r) => {
      try {
        return [{ ...r, body: pendingText(r.body) }];
      } catch {
        return [];
      } // An unreadable row must never block other approvals.
    });
  }
  take(id: string) {
    const row = this.db
      .query(
        "DELETE FROM chat_pending WHERE id=? AND id GLOB 'approval2:*' AND scope=? AND attachment=? AND expires>? RETURNING peer,body",
      )
      .get(id, this.scope, this.attachment, Date.now()) as Pending | null;
    if (!row || this.policy(row.peer).send !== "ask") throw Error("Invalid request");
    return { peer: row.peer, text: pendingText(row.body) };
  }
}

// Wrap before encryptSecret, whose no-key path passes through plaintext.
// Legacy unframed requests expire within five minutes and cannot be approved.
function pendingText(body: string): string {
  const decoded = JSON.parse(decryptSecret(body));
  if (typeof decoded?.text !== "string") throw Error("Invalid approval");
  return decoded.text;
}
