import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { TelegramService } from "@overpod/mcp-telegram/service";
import { Api } from "teleproto";
import { returnBigInt } from "teleproto/Helpers.js";
import { getInputPeer, getPeerId } from "teleproto/Utils.js";
import { z } from "zod";
import { isTelegramAuthError } from "./auth-errors.js";
import { ChatAcl, type EditSnapshot, type MediaSnapshot } from "./chat-acl.js";
import { logger, logUser } from "./logger.js";
import { capMessageLimit } from "./message-limit.js";
import {
  planReaction,
  type ReactionSnapshot,
  reactionRequest,
  reactionSummary,
  reactionTools,
  visibleReactors,
} from "./message-reactions.js";
import type { ToolDefinition, ToolDeps } from "./tool-registry.js";
import { sanitize, textResult } from "./tools/helpers.js";
import type { UploadStore } from "./upload-store.js";

// This is the complete protected catalog. A new upstream tool gets no access.
const catalog = new Map([
  ["telegram-list-chats", "dialogs"],
  ["telegram-search-chats", "dialogs"],
  ["telegram-get-unread", "dialogs"],
  ["telegram-search-global", "global"],
  ["telegram-search-messages", "history"],
  ["telegram-read-messages", "history"],
  ["telegram-get-reactions", "reactions"],
  ["telegram-send-reaction", "react"],
  ["telegram-send-message", "send"],
  ["telegram-send-file", "attachment"],
  ["telegram-create-upload-link", "upload"],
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
async function inspectReactions(
  service: TelegramService,
  target: Target,
  acl: ChatAcl,
  messageId: number,
  valid: () => boolean,
) {
  const client = service.getClient();
  if (!client || !Number.isInteger(messageId) || messageId <= 0 || messageId > 0x7fffffff || !valid()) throw Error();
  const [message] = await client.getMessages(target.input, { ids: [messageId] });
  if (!valid() || message?.id !== messageId || !visible(acl, message, target.peer)) throw Error();
  if (message.reactions?.min) {
    const result = await client.invoke(new Api.messages.GetMessagesReactions({ peer: target.input, id: [messageId] }));
    if (!valid()) throw Error();
    if ("updates" in result) {
      for (const update of result.updates) {
        if (
          update instanceof Api.UpdateMessageReactions &&
          update.msgId === messageId &&
          getPeerId(update.peer) === target.peer
        ) {
          message.reactions = update.reactions;
          break;
        }
      }
    }
  }
  return { client, message };
}

export async function applyApprovedReaction(
  service: TelegramService,
  target: Target,
  acl: ChatAcl,
  plan: ReactionSnapshot,
  valid: () => boolean,
) {
  const { client, message } = await inspectReactions(service, target, acl, plan.messageId, valid);
  if (!valid() || !isDeepStrictEqual(planReaction(message, plan.after), plan))
    throw Error("Message or selection changed");
  await client.invoke(reactionRequest(target.input, plan));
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

function captionText(body: string, signature?: string) {
  const caption = signature === undefined ? body : body ? plainText(body, signature) : signature;
  if (caption.length > 1024 || /[\u202a-\u202e\u2066-\u2069\0]/u.test(caption)) throw Error("Invalid caption");
  return caption;
}

export async function sendAttachment(
  service: TelegramService,
  target: Target,
  uploads: UploadStore,
  owner: string,
  accountId: number,
  media: MediaSnapshot,
  body: string,
  valid: () => boolean,
  signature?: string,
) {
  const caption = captionText(body, signature);
  const found = uploads.resolve(owner, media.uploadId);
  const client = service.getClient();
  if (
    !found ||
    !client ||
    found.accountId !== accountId ||
    found.file.fileName !== media.name ||
    found.file.size !== media.size ||
    !valid()
  )
    throw Error("Attachment unavailable");
  if (media.photo && !["image/jpeg", "image/png"].includes(found.file.mimeType ?? "")) throw Error("Invalid photo");
  const file = found.file.inputFile;
  const input = media.photo
    ? new Api.InputMediaUploadedPhoto({ file })
    : new Api.InputMediaUploadedDocument({
        file,
        mimeType: found.file.mimeType ?? "application/octet-stream",
        attributes: [new Api.DocumentAttributeFilename({ fileName: media.name })],
        forceFile: true,
      });
  if (!uploads.consume(owner, media.uploadId)) throw Error("Attachment unavailable");
  await client.invoke(
    new Api.messages.SendMedia({
      peer: target.input,
      media: input,
      message: caption,
      randomId: returnBigInt(randomBytes(8).readBigInt64LE().toString()),
    }),
  );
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
  uploadId?: string;
  caption?: string;
  photo?: boolean;
  includeReactors?: boolean;
  emoji?: string | string[];
  addToExisting?: boolean;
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

        const reactions = reactionSummary(m.reactions);
        yield {
          peer: getPeerId(m.peerId),
          id: m.id,
          date: m.date,
          text: m.message,
          ...(reactions.length && { reactions }),
        };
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
    skipRequireConnection: false,
    strictInput: ["send", "edit", "attachment", "upload", "reactions", "react"].includes(kind),
    ...(kind === "reactions" || kind === "react" ? reactionTools[kind] : {}),
    scanLimit: listingTool ? SCAN_LIMIT : undefined,
    ...(kind === "send"
      ? {
          description:
            "Send plain text. Automatic sends include the account signature. Requests may require user approval in chat or browser. Do not retry pending sends.",
          inputSchema: { chatId: z.string().min(1), text: z.string().min(1).max(4096) },
        }
      : kind === "attachment"
        ? {
            description:
              "Send an uploaded document or JPEG/PNG photo. Upload the bytes first with telegram-create-upload-link. Automatic sends include the account signature in the caption. Pending requests require browser approval; do not retry.",
            inputSchema: {
              chatId: z.string().min(1),
              uploadId: z.string().regex(/^upl_[a-f0-9]{32}$/),
              caption: z.string().max(1024).optional(),
              photo: z.boolean().optional(),
            },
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
                description: `${tool.description} Returns filtered JSON.${kind === "dialogs" ? "" : " Messages include reaction counts when available (me=null means unknown)."} If present, pass nextCursor as cursor with unchanged filters. Scans are bounded. Narrow the date range or chat for deeper searches.`,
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
    !deps.expired?.() &&
    !deps.cancelled?.();
  if (!valid()) throw Error();
  const target = ["media", "send", "edit", "history", "attachment", "reactions", "react"].includes(kind)
    ? await resolveTarget(telegram, a.chatId ?? "")
    : undefined;
  if (!valid() || (target && !acl.policy(target.peer).read)) throw Error();
  if ((kind === "reactions" || kind === "react") && target) {
    const { send } = acl.policy(target.peer);
    if (!a.messageId || (kind === "react" && send === "deny")) throw Error();
    const { client, message } = await inspectReactions(telegram, target, acl, a.messageId, valid);
    if (!valid()) throw Error();
    if (kind === "reactions") {
      const reactions = reactionSummary(message.reactions);
      let reactors: ReturnType<typeof visibleReactors> | undefined;
      if (a.includeReactors && message.reactions?.canSeeList && reactions.length) {
        const list = await client.invoke(
          new Api.messages.GetMessageReactionsList({ peer: target.input, id: message.id, limit: 50 }),
        );
        if (!valid()) throw Error();
        reactors = visibleReactors(list, acl);
      }
      audit("read");
      return textResult(sanitize(JSON.stringify({ peer: target.peer, id: message.id, reactions, reactors })));
    }
    if (a.emoji === undefined) throw Error();
    const plan = planReaction(message, a.emoji, a.addToExisting);
    if (send === "ask") {
      audit("ask");
      if (!deps.confirmSend) {
        acl.request(target.peer, "", { reaction: plan });
        return textResult(
          `Reactions unchanged. Review within five minutes at ${deps.baseUrl}/my/permissions?account=${id}. Do not retry.`,
        );
      }
      const approved = await deps.confirmSend(
        `Change your Telegram reactions?\nAccount: ${me.id}\nChat: ${target.peer}\nMessage #${plan.messageId}\nCurrent: ${plan.before.join(" ") || "none"}\nNew: ${plan.after.join(" ") || "remove all free reactions"}\nMessage text: ${JSON.stringify(plan.original)}`,
      );
      if (!approved) {
        audit("denied");
        return {
          ...textResult("Reactions unchanged. Approval declined, expired, or unavailable. Do not retry."),
          isError: true,
        };
      }
      await applyApprovedReaction(telegram, target, acl, plan, () => valid() && acl.policy(target.peer).send === "ask");
      audit("approved");
    } else {
      await client.invoke(reactionRequest(target.input, plan));
      audit("automatic");
    }
    return textResult(`Updated reactions on [#${plan.messageId}]: ${plan.after.join(" ") || "cleared"}`);
  }
  if (kind === "upload") {
    const result = await tool.handler(a, deps);
    if (!valid()) throw Error();
    return result;
  }
  if (kind === "attachment" && target) {
    const { send, signature } = acl.policy(target.peer);
    const uploads = deps.uploads;
    if (send === "deny" || !uploads || !a.uploadId) throw Error();
    const found = uploads.resolve(userId, a.uploadId);
    if (!found || found.accountId !== id) throw Error();
    const media = { uploadId: a.uploadId, name: found.file.fileName, size: found.file.size, photo: a.photo === true };
    if (media.photo && !["image/jpeg", "image/png"].includes(found.file.mimeType ?? "")) throw Error();
    const body = sanitize(a.caption ?? "");
    captionText(body, send === "allow" ? signature : undefined);
    if (send === "ask") {
      acl.request(target.peer, body, { media });
      audit("ask");
      return textResult(
        `Not sent. Review within five minutes at ${deps.baseUrl}/my/permissions?account=${id}. Do not retry.`,
      );
    }
    await sendAttachment(
      telegram,
      target,
      uploads,
      userId,
      id,
      media,
      body,
      () => valid() && acl.policy(target.peer).send === "allow",
      signature,
    );
    audit("automatic");
    return textResult("Attachment sent.");
  }
  let result: CallToolResult;
  if (kind === "send" && target) {
    const { send, signature } = acl.policy(target.peer);
    const body = sanitize(a.text ?? "");
    if (send === "deny" || !body.trim()) throw Error();
    if (send === "ask") {
      if (deps.confirmSend) {
        if (/[\u202a-\u202e\u2066-\u2069]/u.test(body) || body.includes("\0") || body.length > 4096) throw Error();
        audit("ask");
        const approved = await deps.confirmSend(
          `Send this exact Telegram message?\nAccount: ${me.id}\nRecipient: ${target.peer}\nText: ${JSON.stringify(body)}`,
        );
        if (!approved || !valid() || acl.policy(target.peer).send !== "ask") {
          audit("denied");
          return {
            ...textResult("Not sent. Approval declined, expired, or unavailable. Do not retry."),
            isError: true,
          };
        }
        audit("approved");
        const sent = await sendPlain(telegram, target, body);
        return textResult(`Sent [#${sent.id}]`);
      }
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
      acl.request(target.peer, body, { edit: snapshot });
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
