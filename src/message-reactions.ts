import { Api } from "teleproto";
import { returnBigInt } from "teleproto/Helpers.js";
import { getPeerId } from "teleproto/Utils.js";
import { z } from "zod";
import type { ChatAcl } from "./chat-acl.js";

const customPrefix = "custom:";
const emoji = z
  .string()
  .max(64)
  .refine((value) => {
    if (/^custom:[1-9]\d{0,18}$/.test(value)) return BigInt(value.slice(customPrefix.length)) <= 0x7fffffffffffffffn;
    // Accept both the Unicode presentation form and Telegram's bare heart, dove, etc.
    return (
      !/^⭐\uFE0F?$/u.test(value) &&
      /^(?:\p{RGI_Emoji}|\p{Extended_Pictographic}(?:\u200D\p{Extended_Pictographic})*)$/v.test(value)
    );
  }, "Expected one free emoji or custom:<document ID>");
const selection = z.array(emoji).max(100);
const messageRef = {
  chatId: z.string().min(1).describe("Chat ID or username"),
  messageId: z.number().int().positive().max(0x7fffffff),
};

export const reactionTools = {
  reactions: {
    description:
      "Get reaction counts and your selection on one visible message. Set includeReactors to see up to 50 entries when Telegram and chat permissions allow it.",
    inputSchema: { ...messageRef, includeReactors: z.boolean().optional() },
  },
  react: {
    description:
      "Set your free reactions on one visible message. Replaces your selection by default. Requires Send permission. Do not retry pending approvals.",
    inputSchema: {
      ...messageRef,
      emoji: z
        .union([emoji, selection])
        .describe("One emoji, custom:<document ID>, or a list. Use [] to clear your free reactions."),
      addToExisting: z.boolean().optional().describe("Keep your existing reactions and append new ones."),
    },
  },
};

export const reactionSnapshot = z.strictObject({
  messageId: messageRef.messageId,
  original: z.string(),
  date: z.number().int(),
  editDate: z.number().int().nullable(),
  before: selection,
  after: selection,
});
export type ReactionSnapshot = z.infer<typeof reactionSnapshot>;

function label(reaction: Api.TypeReaction) {
  if (reaction instanceof Api.ReactionEmoji) return reaction.emoticon;
  if (reaction instanceof Api.ReactionCustomEmoji) return customPrefix + reaction.documentId.toString();
  if (reaction instanceof Api.ReactionPaid) return "⭐";
}

export function reactionSummary(data?: Api.MessageReactions) {
  return (data?.results ?? []).flatMap(({ reaction, count, chosenOrder }) => {
    const emoji = label(reaction);
    if (!emoji) return [];
    const paid = reaction instanceof Api.ReactionPaid;
    // A min object omits the account's selection. Zero is a valid chosen order.
    const mine = chosenOrder != null || (paid && !!data?.topReactors?.some((actor) => actor.my));
    return [{ emoji, count, me: data?.min ? null : mine, ...(paid && { paid }) }];
  });
}

export function visibleReactors(list: Api.messages.MessageReactionsList, acl: ChatAcl) {
  const names = new Map<string, string>();
  for (const entity of [...list.users, ...list.chats]) {
    if (entity instanceof Api.User) {
      names.set(getPeerId(entity), [entity.firstName, entity.lastName].filter(Boolean).join(" "));
    } else if ("title" in entity) names.set(getPeerId(entity), entity.title);
  }
  return list.reactions.slice(0, 50).flatMap(({ peerId, reaction }) => {
    const peer = getPeerId(peerId);
    const emoji = label(reaction);
    if (!emoji || reaction instanceof Api.ReactionPaid || !acl.policy(peer).read) return [];
    return [{ peer, name: names.get(peer) || undefined, emoji }];
  });
}

export function planReaction(message: Api.Message, requested: string | string[], append = false): ReactionSnapshot {
  if (message.reactions?.min || (append && !requested.length)) throw Error("Incomplete selection");
  const before = (message.reactions?.results ?? [])
    .filter((r) => r.chosenOrder != null && !(r.reaction instanceof Api.ReactionPaid))
    .sort((a, b) => Number(a.chosenOrder) - Number(b.chosenOrder))
    .map((r) => label(r.reaction));
  const additions = Array.isArray(requested) ? requested : [requested];
  const next = new Set<string>();
  for (const value of [...(append ? before : []), ...additions]) {
    if (!value) throw Error("Invalid reaction");
    // Telegram uses bare emoji such as ❤. Treat the presentation variant ❤️ as the same reaction.
    next.add(value.replaceAll("\uFE0F", ""));
  }
  return reactionSnapshot.parse({
    messageId: message.id,
    original: message.message,
    date: message.date,
    editDate: message.editDate ?? null,
    before,
    after: [...next],
  });
}

export function reactionRequest(peer: Api.TypeInputPeer, plan: ReactionSnapshot) {
  return new Api.messages.SendReaction({
    peer,
    msgId: plan.messageId,
    reaction: plan.after.map((value) =>
      value.startsWith(customPrefix)
        ? new Api.ReactionCustomEmoji({ documentId: returnBigInt(value.slice(customPrefix.length)) })
        : new Api.ReactionEmoji({ emoticon: value }),
    ),
  });
}
