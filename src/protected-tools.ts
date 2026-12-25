import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { Api } from "teleproto";
import { getInputPeer, getPeerId } from "teleproto/Utils.js";
import { z } from "zod";
import { ChatAcl } from "./chat-acl.js";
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
export function sendPlain(service: TelegramService, target: Target, body: string, signature?: string) {
  const client = service.getClient();
  if (!client || !body.trim() || /[\u202a-\u202e\u2066-\u2069]/u.test(body) || body.includes("\0"))
    throw Error("Invalid message");
  const message = signature === undefined ? body : `${body}\n\n${signature}`;
  if (message.length > 4096 || signature?.trim() === "") throw Error("Invalid signed message");
  return client.sendMessage(target.input, { message, formattingEntities: [], linkPreview: false });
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
  const peer = getPeerId(m.peerId);
  if ((expected && peer !== expected) || !acl.policy(peer).read) return false;
  if (m.fromId && !acl.policy(getPeerId(m.fromId)).read) return false;
  return !m.entities?.some(
    (e) =>
      e instanceof Api.MessageEntityMentionName ||
      e instanceof Api.MessageEntityMention ||
      e instanceof Api.MessageEntityTextUrl ||
      e instanceof Api.MessageEntityUrl,
  );
}
type Args = {
  chatId?: string;
  messageId?: number;
  downloadId?: string;
  limit?: number;
  skip?: number;
  offsetId?: number;
  offsetDate?: number;
  query?: string;
  minDate?: number;
  maxDate?: number;
  filterType?: string;
  text?: string;
};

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
  if (kind === "dialogs") {
    for await (const d of client.iterDialogs({ offsetDate: a.offsetDate, limit: undefined })) {
      if (!valid()) throw Error();
      if (!d.entity) continue;
      const peer = getPeerId(d.entity);
      if (!acl.policy(peer).read || !d.name) continue;
      if (name === "telegram-get-unread" && !d.unreadCount) continue;
      const type = d.isUser ? "private" : d.isGroup ? "group" : "channel";
      if (
        a.filterType === "contact_requests"
          ? !(d.entity instanceof Api.User && !d.entity.contact && !d.entity.bot && !d.entity.self)
          : a.filterType && a.filterType !== type
      )
        continue;
      if (
        a.query &&
        ![d.name, "username" in d.entity ? d.entity.username : ""].some((x) =>
          x?.toLowerCase().includes(a.query?.toLowerCase().replace(/^@/, "") ?? ""),
        )
      )
        continue;
      if (skip > 0) {
        skip--;
        continue;
      }
      rows.push({ peer, name: d.name, type, unread: d.unreadCount });
      if (rows.length === limit) break;
    }
  } else {
    for await (const m of client.iterMessages(target?.input, {
      limit: undefined,
      offsetId: a.offsetId ?? 0,
      offsetDate: a.maxDate ?? 0,
      search: a.query,
    })) {
      if (!valid()) throw Error();
      if (a.minDate && m.date < a.minDate) break;
      if (!visible(acl, m, target?.peer) || (a.maxDate && m.date >= a.maxDate)) continue;
      if (skip > 0) {
        skip--;
        continue;
      }
      rows.push({ peer: getPeerId(m.peerId), id: m.id, date: m.date, text: m.message });
      if (rows.length === limit) break;
    }
  }
  return textResult(
    sanitize(JSON.stringify({ rows, ...(rows.length === limit && { nextSkip: (a.skip ?? 0) + limit }) })),
  );
}

export function protectedTool(tool: ToolDefinition): ToolDefinition | null {
  const kind = catalog.get(tool.name);
  if (!kind) return null;
  if (kind === "account") return tool;
  const listingTool = ["dialogs", "history", "global"].includes(kind);
  return {
    ...tool,
    ...(kind === "send"
      ? {
          description:
            "Send plain text. Automatic sends include the account signature. Pending requests require browser approval. Do not retry pending sends.",
          inputSchema: { chatId: z.string().min(1), text: z.string().min(1).max(4096) },
        }
      : listingTool
        ? {
            description: `${tool.description} Returns filtered JSON. Repeat with skip=nextSkip and unchanged filters to continue.`,
            inputSchema: { ...tool.inputSchema, skip: z.number().int().nonnegative().optional() },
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
      } catch {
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
  const acl = new ChatAcl(sessions.getDb(), userId, (await telegram.getMe()).id, attachment);
  const rev = acl.revision();
  const bound = () => sessions.getAccountAttachmentId(userId, id) === attachment && acl.revision() === rev;
  const valid = () =>
    bound() &&
    sessions.getActiveAccountId(userId) === id &&
    sessions.getSession(userId, id) === telegram &&
    !deps.expired?.();
  if (!valid()) throw Error();
  const target = ["media", "send", "history"].includes(kind)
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
    result = await tool.handler({ ...a, chatId: target.peer }, { ...deps, mediaAllowed });
  } else if (["dialogs", "history", "global"].includes(kind)) {
    result = await listing(kind, tool.name, a, telegram, acl, target, valid);
  } else throw Error();
  if (!valid() || result.isError) throw Error();
  audit("read");
  return result;
}
