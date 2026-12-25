import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { Api } from "teleproto";
import { getInputPeer, getPeerId } from "teleproto/Utils.js";
import { z } from "zod";
import { isTelegramAuthError } from "./auth-errors.js";
import { ChatAcl, type EditSnapshot } from "./chat-acl.js";
import { logger, logUser } from "./logger.js";
import { capMessageLimit } from "./message-limit.js";
import type { ToolDefinition, ToolDeps } from "./tool-registry.js";
import { sanitize, textResult } from "./tools/helpers.js";

// This is the complete protected catalog. A new upstream tool gets no access.
const catalog = new Map([
  ["telegram-list-chats", "dialogs"],
  ["telegram-search-chats", "dialogs"],
  ["telegram-get-unread", "dialogs"],
  ["telegram-search-global", "global"],
  ["telegram-search-messages", "history"],
  ["telegram-read-messages", "history"],
  ["telegram-send-message", "send"],
  ["telegram-edit-message", "edit"],
  ["telegram-download-media", "media"],
  ["telegram-view-media", "media"],
  ["telegram-accounts-list", "account"],
  ["telegram-accounts-current", "account"],
  ["telegram-accounts-switch", "account"],
]);

export async function resolveTarget(service: TelegramService, ref: string) {
  const entity = await service.resolveChat(ref);
  const peer = getPeerId(entity);
  if (/^-?\d+$/.test(ref) && peer !== ref) throw Error("Ambiguous id");
  return {
    peer,
    input: getInputPeer(entity),
  };
}
type Target = Awaited<ReturnType<typeof resolveTarget>>;
function plainText(body: string, signature?: string) {
  if (!body.trim() || /[\u202a-\u202e\u2066-\u2069]/u.test(body) || body.includes("\0")) throw Error("Invalid message");
  const message = signature === undefined ? body : `${body}\n\n${signature}`;
  if (message.length > 4096 || signature?.trim() === "") throw Error("Invalid signed message");
  return message;
}
export function sendPlain(service: TelegramService, target: Target, body: string, signature?: string) {
  const client = service.getClient();
  if (!client) throw Error();
  return client.sendMessage(target.input, {
    message: plainText(body, signature),
    formattingEntities: [],
    linkPreview: false,
  });
}

// The upstream flattened message DTO loses the peer provenance of forwarded
// content. Project only original messages from the existing client's raw iterator.
export function visible(acl: ChatAcl, m: Api.Message, expected?: string) {
  if (
    !(m instanceof Api.Message) ||
    !m.peerId ||
    m.fwdFrom ||
    m.viaBotId ||
    m.action ||
    ("savedPeerId" in m && m.savedPeerId) ||
    m.replyTo?.replyToPeerId ||
    m.replyTo?.quoteText
  )
    return false;
  // A private dialog with the author has no bearing on this chat.
  const peer = getPeerId(m.peerId);
  if ((expected && peer !== expected) || !acl.policy(peer).read) return false;
  return !m.entities?.some(
    (e) =>
      e instanceof Api.MessageEntityMentionName ||
      e instanceof Api.MessageEntityMention ||
      e instanceof Api.MessageEntityTextUrl ||
      e instanceof Api.MessageEntityUrl,
  );
}
export async function inspectEditable(
  service: TelegramService,
  target: Target,
  acl: ChatAcl,
  meId: string,
  messageId: number,
): Promise<EditSnapshot> {
  const client = service.getClient();
  if (!client || !Number.isSafeInteger(messageId) || messageId <= 0) throw Error();
  const [message] = await client.getMessages(target.input, { ids: [messageId] });
  if (
    !message ||
    message.id !== messageId ||
    !visible(acl, message, target.peer) ||
    !message.out ||
    (message.fromId ? getPeerId(message.fromId) !== meId : target.peer.startsWith("-")) ||
    message.replyMarkup ||
    (message.media && !(message.media instanceof Api.MessageMediaEmpty)) ||
    typeof message.message !== "string"
  )
    throw Error("Message cannot be edited");
  return { messageId, original: message.message, date: message.date, editDate: message.editDate ?? null };
}

export async function editPlain(
  service: TelegramService,
  target: Target,
  acl: ChatAcl,
  meId: string,
  snapshot: EditSnapshot,
  body: string,
  valid: () => boolean,
  signature?: string,
) {
  const text = plainText(body, signature);
  const current = await inspectEditable(service, target, acl, meId, snapshot.messageId);
  if (!valid() || JSON.stringify(current) !== JSON.stringify(snapshot)) throw Error("Message changed");
  const client = service.getClient();
  if (!client) throw Error();
  return client.editMessage(target.input, {
    message: snapshot.messageId,
    text,
    formattingEntities: [],
    linkPreview: false,
  });
}

type Args = {
  chatId?: string;
  messageId?: number;
  downloadId?: string;
  limit?: number;
  skip?: number;
  cursor?: string;
  offsetId?: number;
  offsetDate?: number;
  query?: string;
  minDate?: number;
  maxDate?: number;
  filterType?: string;
  text?: string;
};

const SCAN_LIMIT = 300;
type Page = { stream: AsyncGenerator<object | null>; key: string; expires: number; client: unknown };
// Hold the SDK iterator, never expose offsets or peer IDs of filtered records.
// Single use and bounded both in time and count. Recheck ACL on every resume.
const pages = new Map<string, Page>();
function savePage(page: Page) {
  const id = randomUUID();
  if (pages.size >= 32) pages.delete(pages.keys().next().value as string);
  pages.set(id, page);
  setTimeout(() => pages.delete(id), 60000).unref();
  return id;
}
async function listing(
  kind: string,
  name: string,
  a: Args,
  service: TelegramService,
  acl: ChatAcl,
  target: Target | undefined,
  valid: () => boolean,
) {
  const client = service.getClient();
  if (!client) throw Error();
  const limit = Math.min(100, capMessageLimit(a.limit ?? 10));
  if (!Number.isInteger(limit) || limit < 1) throw Error();
  let skip = a.skip ?? 0;
  const rows: object[] = [];

  const key = JSON.stringify([
    acl.scope,
    acl.attachment,
    acl.revision(),
    name,
    target?.peer,
    a.query,
    a.filterType,
    a.offsetId,
    a.offsetDate,
    a.minDate,
    a.maxDate,
  ]);
  const page = a.cursor ? pages.get(a.cursor) : undefined;
  if (a.cursor) {
    if (!page || page.client !== client || page.key !== key || page.expires <= Date.now() || skip) throw Error();
    pages.delete(a.cursor);
  }
  const stream = page?.stream ?? scan();
  for (let seen = 0; seen < SCAN_LIMIT; seen++) {
    if (!valid()) throw Error();
    const item = await stream.next();
    if (!valid()) throw Error();
    if (item.done) break;
    if (!item.value) continue;
    if (skip) {
      skip--;
      continue;
    }
    rows.push(item.value);
    if (rows.length === limit) break;
  }
  // Only visible rows determine continuation. Never reveal that a short
  // page hit the raw scan budget, or probe beyond a full page for more hits.
  if (rows.length < limit) return textResult(sanitize(JSON.stringify({ rows })));
  const nextCursor = savePage({ stream, key, client, expires: Date.now() + 60000 });
  return textResult(sanitize(JSON.stringify({ rows, nextCursor })));
  async function* scan(): AsyncGenerator<object | null> {
    if (!client) throw Error();
    if (kind === "dialogs") {
      for await (const d of client.iterDialogs({
        offsetDate: a.offsetDate === 0 ? undefined : a.offsetDate,
        limit: undefined,
      })) {
        if (!d.entity) {
          yield null;
          continue;
        }
        const peer = getPeerId(d.entity);
        if (!acl.policy(peer).read || !d.name) {
          yield null;
          continue;
        }
        if (name === "telegram-get-unread" && !d.unreadCount) {
          yield null;
          continue;
        }
        const type = d.isUser ? "private" : d.isGroup ? "group" : "channel";
        if (
          a.filterType === "contact_requests"
            ? !(d.entity instanceof Api.User && !d.entity.contact && !d.entity.bot && !d.entity.self)
            : a.filterType && a.filterType !== type
        ) {
          yield null;
          continue;
        }
        if (
          a.query &&
          ![d.name, "username" in d.entity ? d.entity.username : ""].some((x) =>
            x?.toLowerCase().includes(a.query?.toLowerCase().replace(/^@/, "") ?? ""),
          )
        ) {
          yield null;
          continue;
        }

        yield { peer, name: d.name, type, unread: d.unreadCount };
      }
    } else {
      for await (const m of client.iterMessages(target?.input, {
        limit: undefined,
        offsetId: a.offsetId ?? 0,
        offsetDate: a.maxDate ?? 0,
        search: a.query,
      })) {
        if (a.minDate && m.date < a.minDate) break;
        if (!visible(acl, m, target?.peer) || (a.maxDate && m.date >= a.maxDate)) {
          yield null;
          continue;
        }

        yield { peer: getPeerId(m.peerId), id: m.id, date: m.date, text: m.message };
      }
    }
  }
}
export function protectedTool(tool: ToolDefinition): ToolDefinition | null {
  const kind = catalog.get(tool.name);
  if (!kind) return null;
  if (kind === "account") return tool;
  const listingTool = ["dialogs", "history", "global"].includes(kind);
  return {
    ...tool,
    // Protected downloads must authenticate the active account before getMe.
    skipConnectionFor: undefined,
    strictInput: kind === "send" || kind === "edit",
    scanLimit: listingTool ? SCAN_LIMIT : undefined,
    ...(kind === "send"
      ? {
          description:
            "Send plain text. Automatic sends include the account signature. Pending requests require browser approval. Do not retry pending sends.",
          inputSchema: { chatId: z.string().min(1), text: z.string().min(1).max(4096) },
        }
      : kind === "edit"
        ? {
            description: "Edit your own existing plain-text message. Automatic edits include the account signature.",
            inputSchema: {
              chatId: z.string().min(1),
              messageId: z.number().int().positive(),
              text: z.string().min(1).max(4096),
            },
          }
        : listingTool
          ? {
              description: `${tool.description} Returns filtered JSON. If present, pass nextCursor as cursor with unchanged filters. Scans are bounded. Narrow the date range or chat for deeper searches.`,
              inputSchema: {
                ...tool.inputSchema,
                skip: z.number().int().nonnegative().max(299).optional(),
                cursor: z.string().uuid().optional(),
              },
            }
          : {}),
    handler: async (args, deps) => {
      const audit = (decision: string) =>
        logger.info("Chat access", {
          component: "tools",
          event: "acl.decision",
          tool: tool.name,
          userId: logUser(deps.userId ?? ""),
          scope: String(deps.sourceAccountId),
          outcome: decision,
        });
      try {
        const result = await enforce(kind, tool, args as Args, deps, audit);
        return result;
      } catch (error) {
        if (isTelegramAuthError(error)) throw error;
        audit("denied");
        return { ...textResult("Access denied or operation unavailable."), isError: true };
      }
    },
  };
}
async function enforce(
  kind: string,
  tool: ToolDefinition,
  a: Args,
  deps: ToolDeps,
  audit: (decision: string) => void,
): Promise<CallToolResult> {
  const { telegram, sessions, userId, sourceAccountId: id, sourceAttachmentId: attachment } = deps;
  if (!userId || !sessions || id === undefined || !attachment) throw Error();
  const me = await telegram.getMe();
  const acl = new ChatAcl(sessions.getDb(), userId, me.id, attachment);
  const rev = acl.revision();
  const bound = () => sessions.getAccountAttachmentId(userId, id) === attachment && acl.revision() === rev;
  const valid = () =>
    bound() &&
    sessions.getActiveAccountId(userId) === id &&
    sessions.getSession(userId, id) === telegram &&
    !deps.expired?.();
  if (!valid()) throw Error();
  const target = ["media", "send", "edit", "history"].includes(kind)
    ? await resolveTarget(telegram, a.chatId ?? "")
    : undefined;
  if (!valid() || (target && !acl.policy(target.peer).read)) throw Error();
  let result: CallToolResult;
  if (kind === "send" && target) {
    const { send, signature } = acl.policy(target.peer);
    const body = sanitize(a.text ?? "");
    if (send === "deny" || !body.trim()) throw Error();
    if (send === "ask") {
      acl.request(target.peer, body);
      audit("ask");
      return textResult(
        `Not sent. Review within five minutes at ${deps.baseUrl}/my/permissions?account=${id}. Do not retry.`,
      );
    }
    audit("automatic");
    const sent = await sendPlain(telegram, target, body, signature);
    return textResult(`Sent [#${sent.id}]`);
  }
  if (kind === "edit" && target) {
    const { edit, signature } = acl.policy(target.peer);
    if (edit === "deny" || !a.messageId) throw Error();
    const body = sanitize(a.text ?? "");
    plainText(body, edit === "allow" ? signature : undefined);
    const snapshot = await inspectEditable(telegram, target, acl, me.id, a.messageId);
    if (!valid() || acl.policy(target.peer).edit !== edit) throw Error();
    if (edit === "ask") {
      acl.request(target.peer, body, snapshot);
      audit("ask");
      return textResult(
        `Not edited. Review within five minutes at ${deps.baseUrl}/my/permissions?account=${id}. Do not retry.`,
      );
    }
    await editPlain(
      telegram,
      target,
      acl,
      me.id,
      snapshot,
      body,
      () => valid() && acl.policy(target.peer).edit === "allow",
      signature,
    );
    audit("automatic");
    return textResult(`Edited [#${snapshot.messageId}]`);
  }
  if (kind === "media" && target) {
    const client = telegram.getClient();
    if (!client || !a.messageId) throw Error();
    if (a.downloadId && deps.downloads?.get(userId, a.downloadId)?.accountId !== id) throw Error();
    const [message] = await client.getMessages(target.input, { ids: [a.messageId] });
    if (
      !(message?.media instanceof Api.MessageMediaPhoto || message?.media instanceof Api.MessageMediaDocument) ||
      message.id !== a.messageId ||
      !visible(acl, message, target.peer) ||
      !valid()
    )
      throw Error();
    const mediaAllowed = () => {
      try {
        return bound() && acl.policy(target.peer).read;
      } catch {
        return false;
      }
    };
    result = await tool.handler({ ...a, chatId: target.peer }, { ...deps, mediaAllowed, checkedMedia: message });
  } else if (["dialogs", "history", "global"].includes(kind)) {
    result = await listing(kind, tool.name, a, telegram, acl, target, valid);
  } else throw Error();
  if (!valid() || result.isError) throw Error();
  audit("read");
  return result;
}
