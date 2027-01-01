# MCP Telegram Cloud

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Hosted](https://img.shields.io/badge/hosted-mcp--telegram.com-2AABEE)](https://mcp-telegram.com)

**Chatroost** is a free, open-source Telegram MCP server for ChatGPT and Claude.
Search your existing Telegram messages, check which deadline you confirmed,
or draft a reply. Connect your personal account by QR code without creating a bot.

**[Install Chatroost in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6ac8a2e1dc6c8191b02371ae59537f48)** · [ChatGPT guide](https://mcp-telegram.com/docs/quickstart/chatgpt?utm_source=github&utm_medium=readme&utm_campaign=find_deadline&utm_content=cloud_chatgpt) · [Claude setup](https://mcp-telegram.com/docs/quickstart/claude?utm_source=github&utm_medium=readme&utm_campaign=find_deadline&utm_content=cloud_claude) · [Manual setup on Windows](https://www.youtube.com/watch?v=IAyP2NJ9Jp8&t=183s)

For your own deployment, [self-host this multi-user server](#quick-start-self-hosted)
or [run the single-user CLI locally](https://github.com/mcp-telegram/mcp-telegram#quick-start).

## Protected self-hosting in this fork

**Breaking change.** The server enables chat permissions by default. Open
`/my/settings` → **Chat permissions** in the browser. Choose the sending
account, then select a dialog (up to 100 recent dialogs) or enter its marked
Telegram ID. Users have positive IDs, groups negative IDs and channels and
supergroups use `-100…`. Check the ID before saving. A migrated group may
need a rule for its new ID. Choose Inherit twice to remove a rule.

- Defaults are read **allow**, send **ask**, edit **deny**. Denying read always blocks sending, reacting and editing.
  For an allowlist set both defaults to deny and grant individual exceptions.
  An account switch selects that account's rules. Configure every linked account.
- **Ask** queues the exact plain text for five minutes. Open the returned
  browser link, check the account, recipient ID and text, then send once or
  reject. The server sends directly on approval. Browser approval requires a web session. Do not
  repeat the tool call. A timeout after dispatch has an unknown outcome.
  Optional `CHAT_ACL_IN_CHAT_APPROVAL=1` enables MCP form elicitation for text and reactions when the
  host advertises form support and its OAuth client ID is listed in
  `CHAT_ACL_IN_CHAT_APPROVAL_CLIENT_IDS` (comma-separated, exact matches).
  An empty list or an unlisted client keeps browser approval. Use only
  registrations with trusted, controlled redirect URIs. Never trust a client
  by its display name. Each MCP session is bound to its OAuth client and user. The server presents the exact recipient and
  message, sends only after explicit acceptance, and rechecks the account and
  ACL after the answer. Declines, errors and timeouts never send or fall back
  to a second approval. Hosts without form support retain browser approval.
  This option trusts the MCP client to report a genuine user confirmation;
  any holder of a listed client's bearer token could fabricate an elicitation
  response. Leave it disabled when browser-only authority is required.
- **Allow** appends the configured signature on the server. Overlong messages
  fail instead of truncating the signature. Formatting, previews, replies,
  quotes and scheduled sends are unavailable. Client prompts depend
  on the host. The server retains the original write annotations and OAuth
  checks. See [MCP tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools),
  [OpenAI MCP server guidance](https://developers.openai.com/plugins/build/mcp-server)
  and [Codex configuration](https://developers.openai.com/codex/config-reference).
- Rules in SQLite follow the owner and numeric Telegram identity across
  reconnects. Approvals and downloads also require the original attachment.
  Saving any rule cancels pending requests and invalidates outstanding media
  tickets for that account immediately, including one-time links. Configure
  `SESSION_ENCRYPTION_KEY` before use. Without it pending bodies and sessions
  are stored in plaintext. Expired requests are purged every minute.
  Audit events `acl.decision` and `acl.browser` use the existing server logger
  without message bodies or chat names. DestructiveGuard keeps its own audit.

### Protected catalog

All names below have the `telegram-` prefix. Only 17 of the 188 cloud
definitions are registered. New definitions are excluded by default.

| Tools | Behavior |
| --- | --- |
| accounts-list, accounts-current, accounts-switch | Existing owner-bound account controls |
| list-chats, search-chats, get-unread | Dialog metadata only, without message previews |
| read-messages, search-messages, search-global | Filtered original messages with peer, ID, date, text and reaction counts when present |
| get-reactions | Read one visible message's reactions and optionally see who reacted |
| send-reaction | Set, add or clear your free reactions under the Send policy |
| view-media, download-media | Verified message owner and source, photos and documents only |
| send-message | Plain text to one resolved peer |
| create-upload-link, send-file | Upload and send a document or JPEG/PNG photo to an allowed peer |
| edit-message | Edit your own original plain-text message, subject to independent edit policy |

Protected text sends accept only `chatId` and `text`. Attachments accept `chatId`, `uploadId`, an optional `caption` and `photo` (true for JPEG/PNG photos). Upload the bytes first with `telegram-create-upload-link`. Attachments use the same Send ACL, exact single-use upload ID and caption in browser approvals, and the automatic signature in captions. Unknown arguments including
`topicId` and `replyTo` fail validation before queuing or sending.
After upgrading, submit any outstanding legacy approvals again.

History and both message searches include `reactions` directly on each row
that has them, with no extra Telegram calls. Each entry contains
`emoji`, `count` and `me` (`null` when Telegram omits
your selection). Use `telegram-get-reactions` with `chatId` and `messageId`
for a single message. With `includeReactors: true`, the result can include
up to 50 reactor entries when Telegram permits the list. Only peers with
read access are shown. Paid reactions are counted only.

`telegram-send-reaction` takes the same IDs and a required `emoji`. Pass
`"👍"` or `["👍", "🔥"]` to replace your selection, set `addToExisting: true`
to append, or pass `[]` to clear your free reactions. Custom emoji use
`custom:<document ID>`. Telegram's account and chat limits apply.
Reactions carry no text signature and cannot spend Stars. **Ask** shows
the message and the exact change in chat or in the browser. Approval
expires if the message or your selection changes.

Listings return JSON in MCP text. A call examines at most 300 entries and
takes the heavy-call slot when that budget exceeds the configured threshold.
Only a full page of visible rows gets a cursor. The next page may be empty.
A short page ends the scan without indicating whether hidden records used
up the budget. This can omit later visible matches. Narrow the date range
or search a specific chat to look deeper. Pass `nextCursor` as `cursor`
with unchanged filters and omit `skip` when resuming. Cursors are single-use, expire after 60
seconds and share a 32-entry process-local cache. Restart the query if the
cursor expires, another instance receives the request or the policy changes.
Permissions apply to the chat containing each message. Denying a private
dialog leaves that person’s posts in allowed groups visible.
The filter conservatively skips
forwards, cross-peer replies, quotes, links and mentions even in allowed dialogs.
Manually copied text, names and media in allowed chats cannot reliably be
attributed to their original source. Revocation cannot recall data already
delivered to a client or cancel a Telegram request already dispatched.

Native forwarding is disabled for all source/destination combinations because
it cannot carry the mandatory signature. Other excluded paths include folders,
topics, comments, updates, drafts, scheduled messages, member and profile
lookups, message links, exports, other upload-based sends and destructive actions.
The destructive toggle does not expand the protected catalog.

Editing is independently controlled by Edit (Deny, Ask, Allow). Existing rules
inherit account defaults, which deny edits until explicitly enabled. Ask shows
both the original and new text in the browser, and rejects an edit if the
message or policy changes before approval. Allow appends the configured
signature to the replacement. Only original, own plain-text messages are
eligible; media, forwarded content and other authors are excluded.
The SQLite migration adds an edit column. Restore the pre-upgrade database
backup before rolling back to a build that predates this schema.

Set `CHAT_ACL=0` and restart **only** to restore the unrestricted legacy
catalog described below. That bypasses all chat policies, signatures and
server-side approvals. Deploy the same mode on all instances and retire old
instances before relying on enforcement. Individual policy changes require
neither restart nor MCP reauthorization.

## What it does

- Exposes a Telegram account to an MCP-aware client (Claude.ai, ChatGPT
  Apps, custom MCP hosts) over Streamable HTTP.
- Read, write and destructive tools. Destructive ones (delete, ban,
  leave) are off by default and enabled per user at `/my/settings`;
  write actions are shown to the user for confirmation by the client.
- OAuth 2.0 with PKCE (RFC 8414 + 7636). Clients register dynamically
  (RFC 7591) or identify themselves with a client ID metadata document.
  QR login is embedded in the OAuth authorize page — connect once; the
  client keeps its token and refreshes it silently.

## Quick start (hosted)

1. In ChatGPT, open [Chatroost](https://chatgpt.com/plugins/plugin_asdk_app_6ac8a2e1dc6c8191b02371ae59537f48) and select **Install plugin** if shown.
   In Claude or a custom MCP client, add `https://mcp.mcp-telegram.com/mcp` with OAuth.
2. Review [how Chatroost accesses Telegram](https://mcp-telegram.com/docs/access-model). The connection can read and send messages across your account, even if your request mentions just one chat.
3. Select **Connect**. On your phone, open **Telegram → Settings → Devices → Link Desktop Device**
   and scan the QR code on the Chatroost sign-in page.
4. Select Chatroost in ChatGPT and ask “Check my Telegram connection without opening any chats.”

Try this with a project name from your own notes, or [browse 12 example prompts](https://mcp-telegram.com/examples).

> Search my Telegram Saved Messages for “Lighthouse”. Which deadline did I confirm?
> Quote the note and show its timestamp. List tentative dates separately. Don't send anything.

To disconnect, end the Chatroost session under **Telegram → Settings → Devices**.

## Quick start (self-hosted)

```bash
git clone https://github.com/mcp-telegram/mcp-telegram-cloud.git
cd mcp-telegram-cloud
cp .env.example .env
# fill in TELEGRAM_API_ID + TELEGRAM_API_HASH (from https://my.telegram.org/apps)
# and ISSUER (your public HTTPS URL). ADMIN_TOKEN is optional but
# recommended — without it admin-only operations on /api/* (stats,
# operator-side session import) return 401.
docker compose -f docker-compose.example.yml up -d --build
```

The example compose file binds to `127.0.0.1:3000` and **does not include
TLS termination**. OAuth clients require HTTPS, so put a reverse proxy
in front (Traefik, nginx + certbot, Caddy, managed LB). See
[`docs/self-hosting.md`](./docs/self-hosting.md) for the threat model,
hardening checklist, and incident response.

> ⚠️ The session database stores live MTProto session strings. Set
> `SESSION_ENCRYPTION_KEY` (32 bytes, hex or base64) to encrypt them at
> rest with AES-256-GCM; without it they are stored in plaintext. The
> hosted service always sets it. Read [`docs/self-hosting.md`](./docs/self-hosting.md)
> §Threat model before running this in production.

## MCP tools exposed

The hosted service exposes almost the whole upstream catalogue (about 175
tools; `bun check-parity` lists the exact set), in three tiers:

- **Read** (`readOnlyHint: true`): chats, messages, search, topics,
  members, profiles, contacts, reactions, stories, stats, stickers, media
  download. Run without a confirmation in clients that honour hints.
- **Write**: send, forward, react, polls, pin, drafts, group and profile
  edits, media uploads (see below). Clients show the outgoing action for
  confirmation.
- **Hard to undo** (`destructiveHint: true`, not gated): editing a sent
  message, group info, a folder or business hours. Clients ask for a
  confirmation; the tools work without the opt-in below.
- **Destructive** (`destructiveHint: true`, e.g.
  `telegram-delete-message`, `telegram-ban-user`, `telegram-leave-group`):
  **off by default**. Each user turns them on at
  [`/my/settings`](https://mcp.mcp-telegram.com/my/settings) (sign in with
  a QR scan) and sees their history at `/my/audit`; a separate daily limit
  applies.

Four upstream tools are never exposed. `telegram-login`, `telegram-logout` and
`telegram-terminate-session` conflict with the OAuth/QR session model, and
`telegram-export-chat` writes to the disk of the server it runs on. Stars tools
are opt-in for self-hosters (`MCP_TELEGRAM_ENABLE_STARS=1`).

## Downloading a voice note or file

Call `telegram-download-media` with `chatId`, `messageId`, and `file: true`.
The result is a ticket, not the bytes: `downloadId`, names, size, an
owner-authenticated `url`, and a `oneTimeUrl` that works once without sign-in
for up to 5 minutes (the ticket itself lives 15 minutes). The server reads the file
from Telegram while it is being downloaded and keeps no copy, so files up to
Telegram's own limit work. Agents can also pull 64 KiB chunks through the same
MCP tool with `downloadId` and `offset`, without extracting an OAuth token.
See [the full flow, recovery cases and security model](docs/downloads.md).

## Sending a local file

The media tools (`telegram-send-file`, `telegram-send-album`,
`telegram-send-voice`, `telegram-send-video-note`, `telegram-send-story`,
`telegram-set-profile-photo`) never take a filesystem path: the server runs
somewhere else, and MCP has no way to carry bytes in a tool call that would
not first drag them through the model's context. They take a `source` that is
either an `uploadId` or a public `https://` URL.

The simplest path for an agent is `telegram-create-upload-link`: give it the
file name and exact size (optionally its SHA-256), and it returns an `uploadId`
and a one-time URL. `curl -T ./file '<url>'` within 5 minutes, then pass the
`uploadId` to a send tool. No token is needed, files can be up to 2000 MiB,
and the server streams the bytes into Telegram without storing them.

Bytes can also travel over plain HTTP to `POST /my/upload`, which accepts
**the same OAuth access token your client uses for `/mcp`**:

```sh
# 1. upload the bytes -> uploadId (valid ~15 min, single use, bound to you)
curl -s --http1.1 -X POST https://mcp.mcp-telegram.com/my/upload \
  -H "authorization: Bearer $TOKEN" \
  -F "file=@./screenshot.png;type=image/png"
# {"id":"upl_…","expiresAt":"…","size":12345,"mime":"image/png"}

# 2. hand that id to a tool
#    telegram-send-file { chatId: "me",
#                         source: { kind: "upload", uploadId: "upl_…" },
#                         caption: "…" }
```

`$TOKEN` is the access token your MCP client obtained during the OAuth flow;
where it is stored depends on the client (credential store, config file,
keychain). Any token that can call `/mcp` can call `/my/upload` — there is no
separate grant to request.

Notes:

- The `uploadId` is bound to the token's account, single-use, and expires
  (`UPLOAD_TTL_SECONDS`, 15 min by default). Upload immediately before the
  tool call, not in advance.
- The **filename you upload with is what the recipient sees**, and it also
  decides the MIME type Telegram reports, so send `report.md`, not `blob`. The
  name is sanitized server-side (leaf name only, control/bidi characters
  stripped, 255-byte cap); if nothing usable survives, the document is sent
  unnamed rather than under a guessed name. For the `https://` URL source the
  name comes from the last path segment of the URL.
- `/my/upload` caps a file at 50 MB by default, refuses a new upload when 20
  are already pending for the account, and is rate-limited per token (see
  [configuration](docs/configuration.md)). Larger files go through the upload
  link. Neither path writes the file to the server's disk.
- Clients that cannot make arbitrary HTTP requests (no shell, no fetch tool)
  cannot use this path. For them the only option is a public `https://` URL,
  which the server fetches behind an SSRF guard.
- Browser uploads at `/my/uploads` still work exactly as before and remain
  CSRF-protected; the token path is for programmatic clients.

## Architecture

- **Transport**: Streamable HTTP (`/mcp`)
- **Auth**: OAuth 2.0 (RFC 8414 + 7591 + 7636/PKCE S256)
- **Login**: QR via MTProto, embedded in OAuth authorize page
- **Storage**: SQLite (sessions, OAuth tokens, usage log)
- **Telegram client**: [`@overpod/mcp-telegram`](https://github.com/mcp-telegram/mcp-telegram)
  in the same process: one client per connected Telegram account, kept in a
  session pool
- **Pages**: React SSR for OAuth and account pages (`app/`), with Hono JSX
  fallbacks; the public website is a separate Next.js app (`web/`)
- **Observability**: structured logs to OTLP HTTP (SigNoz, Grafana
  Cloud, etc.), or stderr if `SIGNOZ_ENDPOINT` is empty
- **Deploy**: Docker. Production runs Docker Swarm + Traefik.

See [`docs/architecture.md`](./docs/architecture.md) for the component
map, request lifecycles, and storage layout.

## Configuration

All runtime config is environment variables. Required:
`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `ISSUER`. `ADMIN_TOKEN` is
recommended — admin-only operations on `/api/*` (stats, operator-side
session import) return `401` without it.

Full reference with required-vs-optional flags and change-impact
warnings: [`docs/configuration.md`](./docs/configuration.md).

## Changes

User-visible changes to the hosted service — including the ones that alter how
often your AI client asks for confirmation, and which actions now need an
opt-in — are in [`CHANGELOG.md`](./CHANGELOG.md).

## Development

```bash
bun install
cp .env.example .env
bun run dev       # bun --hot
bun run test      # unit tests (bun test)
bun run typecheck # tsc --noEmit
bun run lint      # biome
bun run app:build # React pages for OAuth and /my/*
bun run web:build # public website (Next.js)
```

The pre-commit hook (`husky` + `biome check --staged`) runs Biome on
staged files and `gitleaks protect --staged` if Gitleaks is installed locally
(`brew install gitleaks`). The same scan plus TruffleHog runs in CI on
every PR.

## Contributing

PRs welcome. Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md) first —
it covers the cloud-vs-upstream scope split, dev setup, and the
"won't merge" list. By contributing you agree to the
[Code of Conduct](./CODE_OF_CONDUCT.md). See [`ROADMAP.md`](./ROADMAP.md)
for what's planned, what's deferred, and what's explicitly out of scope.

Tool-level features (new `telegram-*` MCP tools, MTProto coverage)
belong in the upstream
[`mcp-telegram`](https://github.com/mcp-telegram/mcp-telegram) repo.
This repo handles hosting concerns: OAuth, multi-user session storage,
rate limiting, landing pages, ops.

## Maintenance

Maintained by **one person** in spare time. Expected response time on
issues and PRs: ~2-3 days. No SLA, no paid support tier — but the
hosted service is best-effort kept up.

Release notes are in [`CHANGELOG.md`](./CHANGELOG.md) and
[GitHub Releases](https://github.com/mcp-telegram/mcp-telegram-cloud/releases).

## Security

Vulnerability disclosure: see [`SECURITY.md`](./SECURITY.md). Please
**do not** open public issues for security problems.

## License

[MIT](./LICENSE) © overpod, 2025-2026.
