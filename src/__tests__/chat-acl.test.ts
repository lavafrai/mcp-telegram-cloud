import { returnBigInt } from "teleproto/Helpers.js";

process.env.ISSUER ??= "https://test.example.com";
process.env.TELEGRAM_API_ID ??= "1";
process.env.TELEGRAM_API_HASH ??= "test";

import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type CallToolResult, ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { Api } from "teleproto";
import { contentSecurityPolicy, securityHeaders } from "../middleware/security-headers.js";
import type { MyRoutesDeps } from "../routes/my.js";
import type { ToolDeps } from "../tool-registry.js";
import { UploadStore } from "../upload-store.js";

const { ChatAcl, migrateAcl, defaultSignature } = await import("../chat-acl.js");
const { protectedTool } = await import("../protected-tools.js");
const { registerAllTools } = await import("../tool-registry.js");
const { TOOLS } = await import("../tools.js");
const { DownloadStore } = await import("../download-store.js");
const { createMyRoutes } = await import("../routes/my.js");
const { config } = await import("../config.js");
const user = (id: number) => new Api.User({ id: returnBigInt(id), accessHash: returnBigInt(42), firstName: "name" });
const msg = (id: number, text: string) =>
  new Api.Message({ id: 1, date: 1, peerId: new Api.PeerUser({ userId: returnBigInt(id) }), message: text });
function fixture() {
  const db = new Database(":memory:");
  migrateAcl(db);
  const acl = new ChatAcl(db, "owner", "111", "attachment");
  const sent: string[] = [];
  const edited: string[] = [];
  const attachments: Api.messages.SendMedia[] = [];
  const reactions: Api.messages.SendReaction[] = [];
  const uploads = new UploadStore(600000);
  const client = {
    invoke: async (
      request:
        | Api.messages.SendMedia
        | Api.messages.SendReaction
        | Api.messages.GetMessageReactionsList
        | Api.messages.GetMessagesReactions,
    ): Promise<unknown> => {
      if (request instanceof Api.messages.SendReaction) reactions.push(request);
      else if (request instanceof Api.messages.SendMedia) attachments.push(request);
      else throw Error("Unexpected request");
      return undefined;
    },
    sendMessage: async (_: unknown, opts: { message: string; formattingEntities: unknown[] }) => {
      assert.deepEqual(opts.formattingEntities, []);
      sent.push(opts.message);
      return { id: 1 };
    },
    editMessage: async (_: unknown, opts: { message: number; text: string; formattingEntities: unknown[] }) => {
      assert.deepEqual(opts.formattingEntities, []);
      edited.push(opts.text);
      return { id: opts.message };
    },
    iterDialogs: (_options?: { offsetDate?: number }) =>
      [2, 3, 4].map((id) => ({ entity: user(id), name: id === 2 ? "SECRET" : "name", unreadCount: 2, isUser: true })),
    iterMessages: () => [msg(2, "SECRET"), msg(3, "visible"), msg(4, "last")],
    getMessages: async () => {
      const m = msg(3, "file");
      m.media = new Api.MessageMediaDocument({});
      return [m];
    },
  };
  const telegram = {
    getClient: () => client,
    getMe: async () => ({ id: "111" }),
    ensureConnected: async () => true,
    resolveChat: async (ref: string) => user(ref === "@alias" ? 2 : Number(ref)),
    openMedia: () => {},
    uploadStream: () => {},
    async loadMediaMessage(_peer: string, _id: number) {
      throw Error("Second lookup");
    },
    async getMediaInfo(peer: string, id: number) {
      await this.loadMediaMessage(peer, id);
      return {
        kind: "document",
        fileId: "doc",
        size: 42,
        mimeType: "audio/ogg",
        fileName: "test.ogg",
      };
    },
  };
  const sessions = {
    getDb: () => db,
    getActiveAccountId: () => 0,
    getAccountAttachmentId: () => "attachment",
    getSession: () => telegram,
    listAccounts: () => [{ accountId: 0, telegramUserId: "owner", addedAt: "now" }],
    getSavedUserIds: () => ["owner"],
    ensureAccountSession: async () => telegram,
  };
  const downloads = new DownloadStore();
  const deps = {
    userId: "owner",
    baseUrl: config.issuer,
    sourceAccountId: 0,
    sourceAttachmentId: "attachment",
    telegram,
    sessions,
    downloads,
    uploads,
  } as unknown as ToolDeps;
  const call = async (name: string, args: Record<string, unknown> = {}, extra: Partial<ToolDeps> = {}) => {
    const t = TOOLS.find((x) => x.name === `telegram-${name}`);
    assert.ok(t);
    const tool = protectedTool(t);
    assert.ok(tool);
    return tool.handler(args, { ...deps, ...extra });
  };
  const deny = () => acl.save({ peer: "2", read: "deny", send: "allow", signature: "" });
  return { acl, db, sent, edited, call, deny, client, sessions, downloads, telegram, uploads, attachments, reactions };
}
it("pins the reviewed catalog and blocks every other tool", () => {
  assert.deepEqual(
    TOOLS.filter(protectedTool)
      .map((t) => t.name.slice(9))
      .sort(),
    [
      "accounts-current",
      "accounts-list",
      "accounts-switch",
      "create-upload-link",
      "download-media",
      "edit-message",
      "get-reactions",
      "get-unread",
      "list-chats",
      "read-messages",
      "search-chats",
      "search-global",
      "search-messages",
      "send-file",
      "send-message",
      "send-reaction",
      "view-media",
    ],
  );
});
const ref = { chatId: "3", messageId: 1 };
const thumbs = new Api.ReactionEmoji({ emoticon: "👍" });
const customId = "5123456789012345678";
const custom = new Api.ReactionCustomEmoji({ documentId: returnBigInt(customId) });
function reactedMessage() {
  const m = msg(3, "visible");
  m.reactions = new Api.MessageReactions({
    canSeeList: true,
    results: [
      new Api.ReactionCount({ reaction: custom, count: 1, chosenOrder: 1 }),
      new Api.ReactionCount({ reaction: thumbs, count: 3, chosenOrder: 0 }),
      new Api.ReactionCount({ reaction: new Api.ReactionPaid(), count: 2 }),
    ],
  });
  return m;
}
function json(result: CallToolResult) {
  const block = result.content[0];
  assert.ok(!result.isError && block.type === "text", JSON.stringify(result));
  return JSON.parse(block.text);
}

it("includes only visible reaction summaries in history and search without extra requests", async () => {
  const { call, deny, client } = fixture();
  deny();
  const hidden = msg(2, "SECRET");
  hidden.reactions = new Api.MessageReactions({ results: [new Api.ReactionCount({ reaction: thumbs, count: 1234 })] });
  const m = reactedMessage();
  client.iterMessages = () => [hidden, m, msg(3, "none")];
  client.getMessages = async () => {
    throw Error("Unexpected per-message lookup");
  };
  const summary = [
    { emoji: `custom:${customId}`, count: 1, me: true },
    { emoji: "👍", count: 3, me: true },
    { emoji: "⭐", count: 2, me: false, paid: true },
  ];
  for (const name of ["read-messages", "search-messages", "search-global"]) {
    const { rows } = json(await call(name, { chatId: "3", query: "test" }));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].reactions, summary);
    assert.equal(rows[1].reactions, undefined);
  }
  client.getMessages = async () => [m];
  assert.deepEqual(json(await call("get-reactions", ref)), { peer: "3", id: 1, reactions: summary });
  assert.deepEqual(json(await call("get-reactions", { ...ref, includeReactors: false })).reactions, summary);
  client.getMessages = async () => [msg(3, "none")];
  assert.deepEqual(json(await call("get-reactions", ref)).reactions, []);
});

it("limits reactor details to explicit requests, visible peers and Telegram's visibility flag", async () => {
  const { call, deny, client } = fixture();
  deny();
  const m = reactedMessage();
  client.getMessages = async () => [m];
  let reads = 0;
  client.invoke = async (request) => {
    assert.ok(request instanceof Api.messages.GetMessageReactionsList);
    assert.equal(request.id, 1);
    assert.equal(request.limit, 50);
    reads++;
    return new Api.messages.MessageReactionsList({
      count: 2,
      chats: [],
      users: [user(2), user(4)],
      reactions: [2, 4].map(
        (id) => new Api.MessagePeerReaction({ peerId: msg(id, "").peerId, date: 1, reaction: thumbs }),
      ),
    });
  };
  const details = () => call("get-reactions", { ...ref, includeReactors: true });
  assert.deepEqual(json(await details()).reactors, [{ peer: "4", name: "name", emoji: "👍" }]);
  assert.equal(json(await call("get-reactions", ref)).reactors, undefined);
  assert.ok(m.reactions);
  m.reactions.canSeeList = false;
  assert.equal(json(await details()).reactors, undefined);
  assert.equal(reads, 1);
});

it("refreshes partial counts only for a matching message and never guesses the account's selection", async () => {
  const { call, client, acl } = fixture();
  const m = msg(3, "partial");
  m.reactions = new Api.MessageReactions({
    min: true,
    results: [new Api.ReactionCount({ reaction: thumbs, count: 3 })],
  });
  client.iterMessages = () => [m];
  client.getMessages = async () => [m];
  acl.save({ peer: "3", read: "allow", send: "allow", signature: "" });
  assert.equal(json(await call("read-messages", { chatId: "3" })).rows[0].reactions[0].me, null);
  let peer = 4;
  client.invoke = async (request) => {
    assert.ok(request instanceof Api.messages.GetMessagesReactions);
    const reactions = reactedMessage().reactions;
    assert.ok(reactions);
    return { updates: [new Api.UpdateMessageReactions({ peer: msg(peer, "").peerId, msgId: 1, reactions })] };
  };
  assert.equal((await call("send-reaction", { ...ref, emoji: "🔥", addToExisting: true })).isError, true);
  peer = 3;
  assert.equal(json(await call("get-reactions", ref)).reactions[0].me, true);
});

it("sets, appends in chosen order, deduplicates and clears free reactions on the checked peer", async () => {
  const { acl, call, client, sent, reactions } = fixture();
  const m = reactedMessage();
  client.getMessages = async () => [m];
  acl.save({ peer: "3", read: "allow", send: "allow", signature: "" });
  const set = (emoji: string | string[], addToExisting = false) =>
    call("send-reaction", { ...ref, emoji, addToExisting });
  assert.equal((await set("🔥")).isError, undefined);
  assert.equal((await set(["👍", "🔥", "🔥"], true)).isError, undefined);
  assert.equal((await set([])).isError, undefined);
  assert.equal((await set(["❤️", "❤"])).isError, undefined);
  assert.equal((await set([], true)).isError, true);
  assert.equal((await set("⭐")).isError, true);
  assert.equal((await set("custom:9223372036854775808")).isError, true);
  assert.equal(reactions.length, 4);
  assert.ok(reactions[0].peer instanceof Api.InputPeerUser);
  assert.equal(reactions[0].peer.userId.toString(), "3");
  assert.equal(reactions[0].msgId, 1);
  const fire = new Api.ReactionEmoji({ emoticon: "🔥" });
  assert.deepEqual(reactions[0].reaction, [fire]);
  assert.deepEqual(reactions[1].reaction, [thumbs, custom, fire]);
  assert.deepEqual(reactions[2].reaction, []);
  assert.deepEqual(reactions[3].reaction, [new Api.ReactionEmoji({ emoticon: "❤" })]);
  assert.deepEqual(sent, []);
});

it("enforces Send and Read independently and rejects hidden, mismatched and stale reaction targets", async () => {
  const { call, deny, client, sessions, reactions, acl } = fixture();
  const args = { ...ref, emoji: "🔥" };
  const react = () => call("send-reaction", args);
  deny();
  acl.save({ peer: "3", read: "allow", send: "deny", signature: "" });
  assert.equal((await react()).isError, true);
  assert.equal((await call("get-reactions", ref)).isError, undefined);
  acl.save({ peer: "3", read: "allow", send: "allow", signature: "" });
  const forwarded = msg(3, "hidden");
  forwarded.fwdFrom = new Api.MessageFwdHeader({ date: 1 });
  for (const name of ["get-reactions", "send-reaction"]) {
    assert.equal((await call(name, { ...args, chatId: "@alias" })).isError, true);
    for (const m of [msg(4, "wrong chat"), Object.assign(msg(3, "wrong ID"), { id: 2 }), forwarded]) {
      client.getMessages = async () => [m];
      assert.equal((await call(name, args)).isError, true);
    }
  }
  client.getMessages = async () => {
    sessions.getActiveAccountId = () => 1;
    return [msg(3, "changed")];
  };
  assert.equal((await react()).isError, true);
  assert.deepEqual(reactions, []);
  assert.deepEqual(acl.pending(), []);
});

it("rechecks the session and Send policy before applying in-chat reaction approvals", async () => {
  const { call, acl, reactions } = fixture();
  const args = { ...ref, emoji: "👍" };
  let cancelled = false;
  const aborted = await call("send-reaction", args, {
    cancelled: () => cancelled,
    confirmSend: async () => {
      cancelled = true;
      return true;
    },
  });
  assert.equal(aborted.isError, true);
  const revoked = await call("send-reaction", args, {
    confirmSend: async () => {
      acl.save({ peer: "3", read: "allow", send: "deny", signature: "" });
      return true;
    },
  });
  assert.equal(revoked.isError, true);
  assert.deepEqual(reactions, []);
  assert.deepEqual(acl.pending(), []);
});

it("binds browser approval to the exact reaction change and rejects stale or replayed requests", async () => {
  const { acl, call, client, sessions, reactions, sent } = fixture();
  const m = reactedMessage();
  m.message = "<b>message</b>";
  client.getMessages = async () => [m];
  const sid = "a".repeat(64);
  const app = createMyRoutes({
    sessions,
    oauth: { getBrowserSessionUser: (v: string) => (v === sid ? "owner" : null) },
  } as unknown as MyRoutesDeps);
  const headers = { origin: config.issuer, cookie: `tg_sid=${sid}` };
  const queue = async () => {
    const result = await call("send-reaction", { ...ref, emoji: [] });
    assert.match(JSON.stringify(result), /permissions/);
    return acl.pending()[0].id;
  };
  const post = (request: string, action = "approve") =>
    app.request("/permissions", {
      method: "POST",
      headers,
      body: new URLSearchParams({
        action,
        request,
        attachment: "attachment",
        revision: String(acl.revision()),
        emoji: "🔥",
      }),
    });
  let id = await queue();
  const html = await (await app.request("/permissions", { headers })).text();
  assert.match(html, /&lt;b&gt;message/);
  assert.match(html, /Remove all free reactions/);
  assert.match(html, /👍/);
  assert.equal((await post(id, "reject")).status, 303);
  id = await queue();
  m.message = "changed";
  assert.equal((await post(id)).status, 409);
  id = await queue();
  m.reactions = undefined;
  assert.equal((await post(id)).status, 409);
  assert.equal(reactions.length, 0);
  m.reactions = reactedMessage().reactions;
  id = await queue();
  assert.equal((await post(id)).status, 303);
  assert.equal((await post(id)).status, 409);
  assert.equal(reactions.length, 1);
  assert.deepEqual(reactions[0].reaction, []);
  assert.deepEqual(sent, []);
});

it("treats a zero dialog offset as no date filter", async () => {
  const { call, client } = fixture();
  const original = client.iterDialogs;
  client.iterDialogs = (options) => {
    assert.equal(options?.offsetDate, undefined);
    return original(options);
  };
  const page = await call("list-chats", { limit: 1, offsetDate: 0 });
  assert.equal(page.isError, undefined);
  assert.match(JSON.stringify(page), /peer.*2/);
});
it("uses independent edit permissions and rejects incoming or stale edits", async () => {
  const { acl, call, client, edited } = fixture();
  const original = msg(3, "original");
  original.out = true;
  client.getMessages = async () => [original];
  const args = { chatId: "3", messageId: 1, text: "replacement" };
  assert.equal(acl.policy("3").edit, "deny");
  assert.equal((await call("edit-message", args)).isError, true);
  acl.save({ peer: "3", read: "allow", send: "deny", edit: "allow", signature: "" });
  assert.equal((await call("edit-message", args)).isError, undefined);
  assert.deepEqual(edited, [`replacement\n\n${defaultSignature}`]);
  original.out = false;
  assert.equal((await call("edit-message", args)).isError, true);
  original.out = true;
  acl.save({ peer: "3", read: "allow", send: "deny", edit: "ask", signature: "" });
  await call("edit-message", args);
  assert.equal(acl.pending()[0]?.edit?.original, "original");
  assert.equal(acl.take(acl.pending()[0].id).edit?.messageId, 1);
  assert.equal(edited.length, 1);
});
it("enforces Send ACL and consumes only the exact approved attachment", async () => {
  const { acl, call, uploads, attachments, telegram } = fixture();
  const file = {
    kind: "uploaded-file" as const,
    size: 12,
    fileName: "photo.jpg",
    mimeType: "image/jpeg",
    inputFile: new Api.InputFile({ id: returnBigInt(1), parts: 1, name: "photo.jpg", md5Checksum: "" }),
  };
  const upload = (accountId = 0) =>
    uploads.put("owner", { accountId, canUse: () => true }, file, "image/jpeg", "photo.jpg").id;
  const uploadId = upload();
  const args = { chatId: "3", uploadId, caption: "caption", photo: true };
  await call("send-file", args);
  assert.equal(attachments.length, 0);
  assert.equal(acl.pending()[0]?.media?.uploadId, uploadId);
  assert.equal(acl.pending()[0]?.media?.name, "photo.jpg");
  const pending = acl.take(acl.pending()[0].id);
  const { sendAttachment, resolveTarget } = await import("../protected-tools.js");
  assert.ok(pending.media);
  const target = await resolveTarget(telegram as unknown as ToolDeps["telegram"], "3");
  await sendAttachment(
    telegram as unknown as ToolDeps["telegram"],
    target,
    uploads,
    "owner",
    0,
    pending.media,
    pending.text,
    () => true,
  );
  assert.ok(attachments[0].media instanceof Api.InputMediaUploadedPhoto);
  assert.equal(attachments[0].message, "caption");
  assert.equal(uploads.resolve("owner", uploadId), null);
  acl.save({ peer: "3", read: "allow", send: "allow", signature: "" });
  assert.equal((await call("send-file", args)).isError, true);
  assert.equal((await call("send-file", { ...args, uploadId: upload(1) })).isError, true);
  assert.equal((await call("send-file", { ...args, uploadId: upload(), photo: false })).isError, undefined);
  assert.equal(attachments[1].message, `caption\n\n${defaultSignature}`);
  assert.ok(attachments[1].media instanceof Api.InputMediaUploadedDocument);
  acl.save({ peer: "3", read: "deny", send: "allow", signature: "" });
  assert.equal((await call("send-file", { ...args, uploadId: upload() })).isError, true);
});

it("sends an elicitation-approved body once and rejects stale or declined approvals", async () => {
  const { acl, call, sent } = fixture();
  const args = { chatId: "3", text: "hello" };
  await call("send-message", args, {
    confirmSend: async (message) => {
      assert.match(message, /Recipient: 3/);
      assert.match(message, /hello/);
      return true;
    },
  });
  await call("send-message", args, { confirmSend: async () => false });
  let cancelled = false;
  await call("send-message", args, {
    cancelled: () => cancelled,
    confirmSend: async () => {
      cancelled = true;
      return true;
    },
  });
  await call("send-message", args, {
    confirmSend: async () => {
      acl.save({ peer: "3", read: "deny", send: "deny", signature: "" });
      return true;
    },
  });
  assert.deepEqual(sent, ["hello"]);
  assert.equal(acl.pending().length, 0);
});

it("negotiates approval with the MCP client and fails closed on unsuccessful prompts", async () => {
  const prior = {
    inChatApproval: config.inChatApproval,
    inChatApprovalClients: config.inChatApprovalClients,
    toolTimeoutMs: config.toolTimeoutMs,
  };
  async function run(mode: string, react = false) {
    const name = react ? "telegram-send-reaction" : "telegram-send-message";
    const send = TOOLS.find((t) => t.name === name);
    assert.ok(send);
    const tool = protectedTool(send);
    const { acl, sent, reactions, telegram, sessions } = fixture();
    config.inChatApproval = mode !== "disabled";
    config.inChatApprovalClients = new Set(mode === "empty" ? [] : ["trusted"]);
    config.toolTimeoutMs = mode === "timeout" ? 2000 : 10000;
    const server = new McpServer({ name: "test", version: "1" });
    assert.ok(tool);
    registerAllTools(server, [tool], {
      userId: "owner",
      clientId: mode === "unlisted" ? "other" : "trusted",
      clientName: "trusted",
      getTelegram: () => telegram as never,
      sessions: sessions as never,
      requireConnection: async () => null,
      baseUrl: config.issuer,
    });
    const form = mode !== "unsupported";
    const client = new Client(
      { name: "trusted", version: "1" },
      { capabilities: form ? { elicitation: { form: {} } } : {} },
    );
    let prompts = 0;
    let prompt = "";
    if (form)
      client.setRequestHandler(ElicitRequestSchema, async (req) => {
        prompts++;
        prompt = req.params.message;
        if (mode === "timeout") return new Promise<never>(() => {});
        if (mode === "error") throw Error("unavailable");
        if (mode === "decline" || mode === "cancel") return { action: mode as "decline" | "cancel" };
        return { action: "accept" as const, content: { confirm: mode !== "unchecked" } };
      });
    const [c, s] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(s), client.connect(c)]);
      const result = await client.callTool({
        name,
        arguments: react ? { ...ref, emoji: "🔥" } : { chatId: "3", text: "hello" },
      });
      const browser = ["disabled", "empty", "unlisted", "unsupported"].includes(mode);
      assert.equal(prompts, browser ? 0 : 1, mode + JSON.stringify(result));
      if (!browser)
        assert.match(
          prompt,
          react
            ? /Account: 111\nChat: 3\nMessage #1\nCurrent: none\nNew: 🔥/
            : /Account: 111\nRecipient: 3\nText: "hello"/,
        );
      assert.deepEqual(sent, !react && mode === "accept" ? ["hello"] : [], mode);
      assert.equal(reactions.length, react && mode === "accept" ? 1 : 0, mode);
      assert.equal(acl.pending().length, browser ? 1 : 0, mode);
      assert.equal(result.isError === true, !browser && mode !== "accept", mode);
    } finally {
      await client.close();
      await server.close();
    }
  }
  try {
    for (const mode of [
      "disabled",
      "empty",
      "unlisted",
      "unsupported",
      "accept",
      "unchecked",
      "decline",
      "cancel",
      "error",
      "timeout",
    ])
      await run(mode);
    for (const mode of ["unsupported", "unlisted", "accept", "unchecked", "decline"]) await run(mode, true);
  } finally {
    Object.assign(config, prior);
  }
});
it("isolates accounts, enforces read veto, and invalidates pending requests", () => {
  const { acl, db, deny } = fixture();
  assert.equal(acl.policy("2").send, "ask");
  acl.request("2", "text");
  const id = acl.pending()[0].id;
  assert.throws(() => new ChatAcl(db, "owner", "111", "other").take(id));
  deny();
  assert.throws(() => acl.take(id));
  assert.equal(acl.policy("2").send, "deny");
  assert.equal(new ChatAcl(db, "owner", "222", "attachment").policy("2").read, true);
  acl.save({ peer: "2", read: "inherit", send: "inherit", signature: "" });
  assert.equal(acl.rules().length, 0);
  assert.throws(() => acl.save({ peer: "@alias", read: "allow", send: "allow", signature: "" }));
});
it("checks canonical peers before calls and filters mixed pages before skip", async () => {
  const { call, deny, client } = fixture();
  deny();
  for (const name of ["read-messages", "send-message", "download-media", "view-media", "search-messages"]) {
    assert.equal((await call(name, { chatId: "@alias", text: "body", messageId: 1 })).isError, true);
  }
  for (const name of ["list-chats", "get-unread", "search-chats", "search-global"]) {
    const r = await call(name, { limit: 1, skip: 1 });
    assert.match(JSON.stringify(r), /peer.*4/);
    assert.doesNotMatch(JSON.stringify(r), /SECRET/);
  }
  const forwarded = msg(3, "SECRET");
  forwarded.fwdFrom = new Api.MessageFwdHeader({ date: 1 });
  client.iterMessages = () => [forwarded, msg(3, "visible")];
  const page = JSON.stringify(await call("read-messages", { chatId: "3" }));
  assert.match(page, /visible/);
  assert.doesNotMatch(page, /SECRET/);
});
it("appends only the configured signature, respects length and account switches", async () => {
  const { acl, call, sent, sessions, telegram } = fixture();
  acl.save({ peer: "", read: "allow", send: "allow", signature: defaultSignature });
  const send = () => call("send-message", { chatId: "3", text: "**hello**", signature: "fake" });
  await send();
  assert.equal((await call("send-message", { chatId: "3", text: "x".repeat(4096) })).isError, true);
  telegram.resolveChat = async () => {
    sessions.getActiveAccountId = () => 1;
    return user(3);
  };
  assert.equal((await send()).isError, true);
  assert.deepEqual(sent, [`**hello**\n\n${defaultSignature}`]);
});
it("revokes existing downloads and one-time URLs when a rule changes", async () => {
  const { acl, call, downloads } = fixture();
  const r = await call("download-media", { chatId: "3", messageId: 1, file: true });
  assert.ok(r.structuredContent);
  const { downloadId, oneTimeUrl } = r.structuredContent as { downloadId: string; oneTimeUrl: string };
  const ticket = downloads.get("owner", downloadId);
  assert.ok(ticket);
  assert.ok(ticket.canRead());
  acl.save({ peer: "3", read: "deny", send: "inherit", signature: "" });
  assert.equal(ticket.canRead(), false);
  assert.ok(!downloads.get("owner", downloadId));
  assert.ok(!downloads.redeem(oneTimeUrl.split("/").pop() ?? ""));
});
it("requires browser authority, correct origin and a single-use exact pending message", async () => {
  const { acl, call, sessions, sent } = fixture();
  await call("send-message", { chatId: "3", text: "<script>alert(1)</script>" });
  assert.deepEqual(sent, []);
  const sid = "a".repeat(64);
  const routes = createMyRoutes({
    sessions,
    oauth: { getBrowserSessionUser: (v: string) => (v === sid ? "owner" : null) },
  } as unknown as MyRoutesDeps);
  const app = new Hono();
  app.use("*", securityHeaders);
  app.route("/", routes);
  const cookie = `tg_sid=${sid}`;
  const page = await app.request("/permissions", { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("content-security-policy"), contentSecurityPolicy());
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(await page.text(), /&lt;script&gt;/);
  const body = new URLSearchParams({
    action: "approve",
    request: acl.pending()[0].id,
    revision: "0",
    attachment: "attachment",
    text: "replaced",
  });
  const post = (origin: string, auth = true) =>
    app.request("/permissions", {
      method: "POST",
      headers: { origin, ...(auth ? { cookie } : { authorization: "Bearer bogus" }) },
      body,
    });
  assert.notEqual((await post(config.issuer, false)).status, 303);
  const forbidden = await post("https://evil.invalid");
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("content-security-policy"), contentSecurityPolicy());
  assert.equal((await post(config.issuer)).status, 303);
  assert.equal((await post(config.issuer)).status, 409);
  assert.deepEqual(sent, ["<script>alert(1)</script>"]);
});

it("browser edit approval applies the frozen replacement and rejects an intervening edit", async () => {
  const { acl, call, client, sessions, edited } = fixture();
  const original = msg(3, "old");
  original.out = true;
  client.getMessages = async () => [original];
  acl.save({ peer: "3", read: "allow", send: "deny", edit: "ask", signature: "" });
  const sid = "a".repeat(64);
  const app = createMyRoutes({
    sessions,
    oauth: { getBrowserSessionUser: (v: string) => (v === sid ? "owner" : null) },
  } as unknown as MyRoutesDeps);
  const queue = () => call("edit-message", { chatId: "3", messageId: 1, text: "new" });
  const approve = () =>
    app.request("/permissions", {
      method: "POST",
      headers: { origin: config.issuer, cookie: `tg_sid=${sid}` },
      body: new URLSearchParams({
        action: "approve",
        request: acl.pending()[0].id,
        revision: String(acl.revision()),
        attachment: "attachment",
        text: "tampered",
      }),
    });
  await queue();
  original.message = "changed";
  assert.equal((await approve()).status, 409);
  assert.deepEqual(edited, []);
  await queue();
  assert.equal((await approve()).status, 303);
  assert.deepEqual(edited, ["new"]);
});

it("supports a global allowlist and rejects blank signatures and stale approvals", () => {
  const { acl, db } = fixture();
  assert.throws(() => acl.save({ peer: "", read: "allow", send: "allow", signature: "\u200b" }));
  acl.save({ peer: "", read: "deny", send: "ask", signature: "Assistant" });
  acl.save({ peer: "3", read: "allow", send: "inherit", signature: "" });
  assert.equal(acl.policy("3").send, "ask");
  assert.equal(acl.policy("4").send, "deny");
  acl.request("3", "approve me");
  const request = acl.pending()[0];
  db.run("UPDATE chat_pending SET expires=0");
  assert.throws(() => acl.take(request.id));
});
it("withholds a result when access changes during retrieval or storage fails", async () => {
  const { call, client, deny, db } = fixture();
  client.iterMessages = () => {
    deny();
    return [msg(2, "SECRET")];
  };
  const result = await call("search-global", { query: "test" });
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/);
  db.close();
  assert.equal((await call("send-message", { chatId: "3", text: "body" })).isError, true);
});
it("does not accept an unrelated private message by its account-wide media ID", async () => {
  const { call } = fixture();
  const r = await call("download-media", { chatId: "4", messageId: 1, file: true });
  assert.equal(r.isError, true);
  assert.ok(!r.structuredContent);
});

it("round-trips envelope-looking plaintext and isolates broken pending rows", () => {
  const { acl, db } = fixture();
  acl.request("3", "old");
  db.run("UPDATE chat_pending SET body='v1:broken'");
  for (const text of ["v1:hello", "v2:any", "approval2:v1:foo"]) {
    acl.request("3", text);
    const [pending] = acl.pending();
    assert.equal(pending.body, text);
    assert.equal(acl.take(pending.id).text, text);
  }
});
it("keeps group posts visible when the same author’s private chat is denied", async () => {
  const { acl, call, client, deny } = fixture();
  acl.save({ peer: "", read: "deny", send: "deny", signature: "Bot" });
  acl.save({ peer: "-7", read: "allow", send: "inherit", signature: "" });
  const m = msg(2, "member");
  m.peerId = new Api.PeerChat({ chatId: returnBigInt(7) });
  m.fromId = new Api.PeerUser({ userId: returnBigInt(2) });
  const dm = msg(2, "private text");
  dm.fromId = m.fromId;
  client.iterMessages = () => [dm, m];
  assert.match(JSON.stringify(await call("search-global", { query: "test" })), /member/);
  deny();
  const result = JSON.stringify(await call("search-global", { query: "test" }));
  assert.match(result, /member/);
  assert.doesNotMatch(result, /private text/);
  assert.equal((await call("read-messages", { chatId: "2" })).isError, true);
  acl.save({ peer: "-7", read: "deny", send: "inherit", signature: "" });
  assert.doesNotMatch(JSON.stringify(await call("search-global", { query: "test" })), /member/);
});
it("does not signal a raw scan boundary through a cursor", async () => {
  const { client, call, deny } = fixture();
  deny();
  let count = 0;
  const source = Array.from({ length: 301 }, (_, i) => (i === 300 ? msg(3, "visible") : msg(2, "SECRET")));
  client.iterMessages = () =>
    new Proxy(source, {
      get(a, k) {
        if (typeof k === "string" && /^\d+$/.test(k)) count++;
        return Reflect.get(a, k);
      },
    });
  const args = { limit: 1, query: "test" };
  const page = await call("search-global", args);
  assert.equal(count, 300);
  const first = page.content[0];
  assert.ok(first.type === "text");
  assert.deepEqual(JSON.parse(first.text), { rows: [] });
  client.iterMessages = () => [];
  assert.deepEqual(await call("search-global", args), page);
});
it("does not reveal a hidden tail after a partial or full page", async () => {
  const { client, call, deny } = fixture();
  deny();
  const args = { limit: 2, query: "test" };
  client.iterMessages = () => [msg(3, "visible")];
  const partial = await call("search-global", args);
  const hidden = Array.from({ length: 600 }, () => msg(2, "SECRET"));
  client.iterMessages = () => [msg(3, "visible"), ...hidden];
  assert.deepEqual(await call("search-global", args), partial);
  const full = await call("search-global", { ...args, limit: 1 });
  const first = full.content[0];
  assert.ok(first.type === "text");
  const { nextCursor } = JSON.parse(first.text);
  assert.ok(nextCursor);
  const tail = await call("search-global", { ...args, cursor: nextCursor });
  assert.deepEqual(tail.content, [{ type: "text", text: '{"rows":[]}' }]);
});
it("resumes a full visible page without rescanning", async () => {
  const { client, call, deny } = fixture();
  deny();
  let count = 0;
  client.iterMessages = () => {
    count++;
    return [msg(3, "first"), msg(2, "SECRET"), msg(4, "visible")];
  };
  const args = { limit: 1, query: "test" };
  const page = await call("search-global", args);
  const first = page.content[0];
  assert.ok(first.type === "text");
  const { nextCursor } = JSON.parse(first.text);
  assert.ok(nextCursor);
  const resume = () => call("search-global", { ...args, cursor: nextCursor });
  assert.match(JSON.stringify(await resume()), /visible/);
  assert.equal(count, 1);
  assert.equal((await resume()).isError, true);
});
it("propagates Telegram auth failures and masks other errors", async () => {
  const { telegram, call } = fixture();
  const revoked = Object.assign(new Error("RPC"), { errorMessage: "SESSION_REVOKED" });
  telegram.getMe = async () => {
    throw revoked;
  };
  await assert.rejects(call("list-chats"), (e) => e === revoked);
  telegram.getMe = async () => {
    throw Error("SECRET");
  };
  assert.doesNotMatch(JSON.stringify(await call("list-chats")), /SECRET/);
});
it("uses the checked document for both real SDK metadata and bounded preview", async () => {
  const { TelegramService } = await import("@overpod/mcp-telegram/service");
  const { telegram, client, call, downloads } = fixture();
  let reads = 0;
  const m = msg(3, "file");
  m.media = new Api.MessageMediaDocument({
    document: new Api.Document({
      id: returnBigInt(77),
      accessHash: returnBigInt(9),
      size: returnBigInt(3),
      mimeType: "image/jpeg",
      attributes: [],
      date: 1,
      fileReference: Buffer.alloc(0),
      dcId: 1,
    }),
  });
  client.getMessages = async () => {
    reads++;
    return [reads === 1 ? m : msg(3, "replacement")];
  };
  Object.assign(client, {
    downloadMedia: async (message: Api.Message) => {
      assert.equal(message, m);
      return Buffer.from([255, 216, 255]);
    },
  });
  Object.setPrototypeOf(telegram, TelegramService.prototype);
  Object.assign(telegram, {
    connected: true,
    client,
    openMedia: TelegramService.prototype.openMedia,
    getMediaInfo: TelegramService.prototype.getMediaInfo,
  });
  const ticket = await call("download-media", { chatId: "3", messageId: 1, file: true });
  assert.equal(downloads.get("owner", String(ticket.structuredContent?.downloadId))?.fileId, "document:77:9");
  assert.equal(reads, 1);
  reads = 0;
  const preview = await call("view-media", { chatId: "3", messageId: 1, full: true });
  assert.equal(preview.content[0].type, "image");
  assert.equal(reads, 1);
});
