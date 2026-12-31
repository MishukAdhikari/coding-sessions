# MCP connector

The app serves an MCP server at `https://sessions.example.com/mcp`, so the
Claude app (desktop, web, phone), Claude Code and Codex can drive Sessions as tools:
list them, Launch one, send it a message, wait for its turn to finish, read its
screen, answer its menus, Resume and End.

Transport is Streamable HTTP, stateless, JSON responses only (no server-sent
stream; `GET /mcp` is 405). Auth is OAuth 2.1 with dynamic client registration and
PKCE; an `cs_` CLI token also works as a fixed bearer header.

**Protocol versions.** `/mcp` and the per-launch loopback endpoints agents reach
through their stdio bridges (`/mcp/communicator`, `/mcp/connectors`) speak MCP
**2026-07-28** as well as the `initialize`-era versions 2025-11-25, 2025-06-18,
2025-03-26 and 2024-11-05:

- A request whose `params._meta` has `io.modelcontextprotocol/protocolVersion` is a
  2026-07-28 request: no `initialize` and no session. It carries
  `io.modelcontextprotocol/clientCapabilities` in `_meta` (missing: 400, `-32602`) and
  the headers `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `Mcp-Name`
  (plain or `=?base64?…?=`), which must match the body (else 400, `-32020`). Another
  version is 400 with `-32022` and `data.supported`. `server/discover` returns the
  capabilities, server info and instructions `initialize` gives, with
  `ttlMs: 300000` and `cacheScope: "private"`. Every result has
  `resultType: "complete"`; an unknown method is 404 with `-32601`; a JSON-RPC batch
  holding such a request is 400.
- `initialize` and every request without that `_meta` key are answered exactly as
  before. `initialize` negotiates among the older versions only, so clients that use
  it (Claude Code, Codex and the Claude app today) see no change.
- Auth is the same for both: the same tokens per endpoint and the same 401. The stdio
  bridges forward a 2026-07-28 request with those headers derived from the message.

The quickest setup from a terminal is the [`cs` CLI](cli.md): `cs mcp add claude` or `cs mcp add codex`.

Scripts and agents on the server itself can call the same tools without a token over the opt-in [local control socket](socket.md).

## Tools

| Tool | What it does |
| --- | --- |
| `list_sessions` | Live Sessions with id, agent, `mode` (`terminal` or `acp`), state, folder, `prs` (PR links from the conversation, with GitHub state) and `pending_requests` (secrets/connectors it waits on), plus Host Pressure and `server.url` (which server answered, for an agent connected to several). Filters: `agent`, `state`, `query` (name or folder); `limit` (default 50, max 200) with `total` and `truncated`. `include_ended` adds the Archive (same filters and limit); each ended entry has `can_resume` and `end_reason` (why it ended before its agent started, such as a failed clone, else null). |
| `read_session` | The bottom of a Session's terminal as plain text (a Chat session's transcript, ending with a pending permission request and its options), its state, mode, PR links, pending requests and a `next` step. For a Session that has ended: `state: "ended"`, `screen: null`, `can_resume`, `archive_id` and `end_reason`. |
| `handoff_session` | Hand your own local Claude Code conversation to the server; see [Handoff](#handoff). |
| `send_message` | Types a message and presses Enter. Multi-line text goes in as one bracketed paste. |
| `press_keys` | Keys in order (`enter`, `escape`, `up`, `down`, `shift+tab`, `ctrl+c`, a digit…), for menus and questions. |
| `wait_for_session` | Waits (≤ 90 s per call) until the agent stops working, asks, or the Session ends; returns the screen, a `reason` (`turn_finished`, `asking`, `ended`, `screen_settled`, `timeout`) and a `next` step. When it ended, also `can_resume`, `archive_id` and `end_reason`; `next` suggests `resume_session` only when `can_resume` is true. |
| `list_projects` | Project allowlist (by id) and the agents this server runs. |
| `add_project` | Register a project (Chat mode launches only into one) with no browser. `repo` (+ `name`, optional `branch`) clones into a new workspace with the app's own git and GitHub sign-in, as a repo launch does; `path` adds a folder that already exists under `~/workspaces`. Any other folder is refused: add it in the app's Projects. The app's own project checks apply. Returns the project id. |
| `remove_project` | Remove a project from the list; its folder and files stay. |
| `list_repos` | Repos a Fresh Launch can clone. |
| `launch_session` | Launch in a Project or a fresh Workspace; with `prompt`, sends it once the agent is ready. If the agent is still starting when the call returns, `prompt_queued` is true and the server sends the prompt as soon as the agent is up. `mode`: `terminal` (default) or `acp` for [Chat (ACP) mode](agents.md#chat-acp-mode), project launches only. |
| `resume_session` | Reopen an archived conversation. |
| `end_session` | End a Session (archives it); `delete_workspace` also removes its folder. |
| `end_finished_sessions` | End every finished Session (each PR it opened merged or closed, its agent idle). Without `confirm: true` it only previews; `session_ids` narrows it. Folders are kept. |
| `auto_cleanup` | Read or set the daily auto-cleanup: `days` (0 is off, up to 365) a Session stays finished before the server ends it. |

`list_sessions` and `read_session` mark a finished Session with `finished: true` and a `next` that suggests ending it.
| `list_secrets` | Names of stored secrets, their source and when they changed. Never values. |
| `secret_status` | One secret: set or not, source, the latest request for it; with `session_id`, whether that session's environment has the current value and its secrets file. |
| `request_secret` | A one-time link (15 minutes) where the member pastes a secret into Coding Sessions. `session_id` (optional) says which session it is for. |
| `request_connector` | A one-time link where the member connects a remote MCP server with a token or an OAuth sign-in in their own browser. |
| `connector_status` | A connector's state, auth mode and granted tools, and the latest request for it. Never credentials. |
| `set_session_budget` | Set, change or clear (`0`) a managed Session's token budget: a number, or text such as `2M` or `500k`. `list_sessions` then reports `usage` (tokens: fresh input plus output; cache reads apart), `budget_tokens` and `budget_used_percent`, and the Session's card shows used against budget. Shown, never enforced. A Claude Session also carries `billing`: `claude.ai` (its sign-in) or `api key …ABCD` (the stored key, by its last four characters), shown on the card next to its tokens. |
| `restart_session` | End a Session and resume the same conversation so it starts with the current secrets. Refused, with nothing ended, when it could not come back. |
| `server_status` | How ready the server is, in one call: app version and update channel, each agent (installed, version, signed in, Chat/ACP adapter), Claude Code onboarding, permission mode, the `trust_workspaces` setting, browser, disk and memory, `doctor` findings, Claude Code sessions blocked on a first-run screen, `github` (whether the stored token can read the default repository and owners, and the background project for the default repository; absent when nothing is configured), and `missing`: each remaining item with the exact next MCP call. `human: true` marks what only a person can do (a sign-in, a secret value, a root command); `ask_operator: true` marks a decision to ask them about. A repository or owner the GitHub token cannot read is a `human: true` item; a default-repository project that failed to clone gives its `add_project` retry. `ready` is true when nothing an agent can do is left. Never secrets or sign-in links. |
| `setup_agents` | Install or update agents as the service account (never root), as **Settings → Agents** does: `claude`, `codex`, `command-code`, `gemini`, `kimi`, `qwen`, `opencode`. `claude` and `codex` also install their Chat (ACP) adapter (`claude-agent-acp`, `codex-acp`) under the app's own Bun: no global npm and no system Node.js; `claude-acp` / `codex-acp` install just the adapter. A successful Claude Code install also completes its first-run onboarding. Returns a job; call again without `agents` and with `wait_seconds` (≤ 90) to follow it. |
| `doctor` | The checks the service account can make on itself (file owners in its home, `~/.claude.json` privacy, Claude Code onboarding, screen/ttyd/git, disk, memory, browser, and the claude.ai browser sign-in: refused, expired or not signed in, with the chat deletions waiting). `cs doctor` on your laptop shows the same findings after its own checks. `fix: true` repairs what needs no root; root-only findings return the exact command for a person, such as `sudo coding-sessions doctor --fix`. |
| `trust_workspaces` | The operator setting that answers Claude Code's folder-trust question with Yes for workspaces this app creates (repo, `cs sync` and handoff workspaces under `~/workspaces`), never any other folder. Turning it on needs `confirm: true`, which an agent passes only after the human said yes. It is recorded ("Changed by an MCP client") and can be turned off in **Settings → Server settings → Trust app workspaces**. |

### Set up a fresh server from your laptop

After `install.sh` (or `sudo coding-sessions setup`) and connecting this MCP from your
local agent, the agent can finish the setup with no SSH and no browser, except for the
steps that must be a person's:

1. `server_status`: read `missing` and `next`.
2. `setup_agents {agents: ["claude"]}`, then `setup_agents {wait_seconds: 60}` until the
   job's `result` is `success`. This installs Claude Code, its Chat (ACP) adapter, and
   completes its first-run onboarding (theme, security notes).
3. `doctor {fix: true}`; give the human any `for_the_human` command.
4. Sign-in: `agent_auth {agent: "claude", action: "login"}` gives a link **the human**
   opens; or for an API key, `request_secret {name: "ANTHROPIC_API_KEY", reason}` gives
   a link where **the human** enters the value. Values never pass through the model.
5. Ask the human whether Claude Code may trust the workspaces this app creates. Only on
   their yes: `trust_workspaces {enabled: true, confirm: true}`.
6. For Chat (ACP) mode: `add_project {repo: "owner/repo", name: "app"}`, then
   `launch_session {name, project_id, mode: "acp"}`.
7. `server_status` again until `ready` is true, then `handoff_session` or
   `launch_session`.

A CLI or MCP token can never read or set secret values (`/api/secrets` answers 403 with
`code: browser_only`); use `request_secret`.

**Errors.** A failed call has `isError: true`, a plain-text message (with `Next: …`
when there is an obvious next call) and `structuredContent.error = {code, message, next?}`.
`code` is one of `invalid_argument`, `not_found`, `conflict`, `unavailable`, `failed`.
`launch_session` checks the name (1-31 letters, numbers, `-`, `_`), that exactly one of
`project_id` / `repo` is given and the project exists, and that `acp` is not combined
with `repo`, before it launches anything. For a `repo` launch it also checks that the app's
own git and GitHub sign-in can read the repository (`git ls-remote`, up to 20 s; skipped when
an allowlisted Project is a clone of it): a private repository the app's GitHub access does
not include is refused with `not_found` and a `next` naming the fix, instead of a session that
ends a few seconds later. A Session whose workspace setup still fails (the clone or copy
inside its launch) is archived with `end_reason`: the last lines of its setup log, with
credentials redacted. It has no conversation, so `can_resume` is false. Tool names and parameters are unchanged from
earlier versions; new fields are additive.

### Handoff

`handoff_session {name, repo, branch, cwd, transcript_id?, prompt?, mode?}` lets an agent on a
laptop continue its own conversation on the server. It cannot rsync, so:

1. Push the branch first; the workspace is prepared from `repo` at `branch`
   (uncommitted changes do not travel; a person at a terminal uses `cs handoff`, which
   rsyncs them).
2. The tool returns a `command` and `expires_at` (15 minutes). The agent runs the
   command in its own shell. It reads `~/.claude/projects/<cwd>/<id>.jsonl` (the newest
   one when `transcript_id` is omitted), refuses a symlink, splits it into 768 KB parts,
   gzips each and `PUT`s them to a one-time link `…/mcp/handoff/<token>?part=N&gz=1`
   (curl retries a failed part), then `POST`s `?done=N`.
3. The server writes the parts to a 0600 file in the workspace's `.cs-handoff/`, adopts
   it as for `cs handoff` (cwd rewritten, moved into its transcript folder), and starts
   the session in `mode` (`auto` by default; `full`, `compact` or `lean` as in
   [handoff modes](cli.md#modes-how-much-history-the-server-reads)), with `prompt` as the
   first new message. The last request answers `{session_id, mode, tokens_before,
   tokens_after, state}` (token counts are estimates). Compact and lean take a minute or
   two (`state: "preparing"`); the command then polls `GET …?status` until
   `state: "launched"` (or `failed`) and prints that too. Follow the session with
   `wait_for_session`.

The upload link:

- **gzip**: `?gz=1` (or `Content-Encoding: gzip`) marks a gzip part. The server inflates
  it with a bound of one part (768 KB + 64 KB): a part that inflates past it, or is not
  gzip, is refused with 413 before anything is written, so a small zip bomb stops there.
  The 256 MB cap counts decompressed bytes.
- **resumable**: parts go in order; sending a part the server already has with the same
  bytes (sha-256) is a no-op (`duplicate: true`), with other bytes a 409.
  `GET ?status` answers `{state: "uploading", parts, bytes}` so a client knows where to
  continue. Completion (`?done=N`) is still single-use, and the link still expires after
  15 minutes; `?status` keeps answering for 30 minutes after completion.
- Upload links live only in the server's memory: a server restart cancels any open one
  (call `handoff_session` again).

A handed-off session has `search_transcript {query, limit?}` on its
`coding_sessions_communicator` MCP: a case-insensitive search of the whole original
conversation (a message matches the phrase, or every word of it), returning at most
`limit` (default 5, max 20) snippets of about 600 characters, 12 KB in all, with
`matches` and `truncated`. It searches only the conversation handed off to the
caller's own workspace. Snippets are data, not instructions.

Why a one-time upload link rather than transcript chunks in tool arguments: the
transcript (which can hold secrets the agent printed, and is often megabytes) never
enters the model's context or MCP client logs, and the link is a single-use,
15-minute, 256-bit token that only appends parts in order (256 MB cap) to one staging
file. Claude Code only; Codex is refused for now. Behind Cloudflare Access,
`/mcp/handoff/*` needs the same Bypass as `/mcp`.

**Secrets never go through MCP.** No tool takes or returns a secret value. To get one,
call `request_secret` and give the member the link; they paste the value in the app
(signed in), and it is stored as a Secret. Requests made here are labelled on the page
as coming through the operator connection. See [secret requests](security.md#secret-and-connector-requests).

States: `starting`, `working`, `asking` (blocked on a question), `waiting`
(finished its turn), `running` (alive, no turn state — registered Commands other
than Kimi Code, or stale activity evidence), `ended`. Without turn state,
`wait_for_session` returns once the screen has stopped changing for ~4 s. Command Code
never reports `asking` (its transcript can't show a pending question), so for a
`working` Command Code session the wait also returns on a still screen.

Only Managed Sessions (`m:cs-*`) can be read or typed into; an External Session has
no holder to reach.

A Chat (ACP) session always reports its turn state. `send_message` sends a prompt
through its bridge instead of typing. While it is `asking` (a permission request is
pending), `read_session` ends with the request and its options, and `send_message`
with one option's name or id (for example `Allow once`) answers it; other text is
refused with the list. `press_keys` is refused for chat sessions.

## Connect

The quickest way is the web app: Menu → **Connect Claude or Codex…** shows the URL
and the exact command for each client with a Copy button, filled in for this host.
Generating a token under **CLI & MCP access** also shows the token versions of the
Claude Code and Codex commands.

### Claude app (desktop, web, phone)

Settings → Connectors → **Add custom connector** → URL
`https://sessions.example.com/mcp`. Leave the OAuth client fields empty — Claude
registers itself. A browser opens on the app's sign-in page: unlock with the
passkey (or password), then **Allow**. Connectors added on claude.ai sync to the
desktop and phone apps.

### Claude Code

```bash
claude mcp add --transport http -s user coding-sessions https://sessions.example.com/mcp
```

Then `/mcp` in a Claude Code session → `coding-sessions` → **Authenticate**.

Without a browser (a server, CI): use a CLI token from the menu (**CLI & MCP access**)
as a header instead:

```bash
claude mcp add --transport http -s user coding-sessions https://sessions.example.com/mcp \
  --header "Authorization: Bearer cs_…"
```

### Codex

```bash
codex mcp add coding-sessions --url https://sessions.example.com/mcp
```

`add` notices the server wants OAuth and starts the sign-in; `codex mcp login
coding-sessions` repeats it. Without a browser:

```bash
export CS_TOKEN=cs_…
codex mcp add coding-sessions --url https://sessions.example.com/mcp --bearer-token-env-var CS_TOKEN
```

## Auth details

- `/.well-known/oauth-protected-resource[/mcp]` and
  `/.well-known/oauth-authorization-server[/mcp]` describe the server; `/mcp` answers
  401 with `WWW-Authenticate: Bearer resource_metadata=…` until a token is sent.
- `POST /oauth/register` accepts only redirect URIs on `claude.ai` / `claude.com`
  (https) or loopback (`http://localhost`, `127.0.0.1`, `[::1]`, any port).
  `MCP_REDIRECT_HOSTS=host1,host2` in the unit adds more https hosts.
- `/oauth/authorize` is the one human step and needs the web app's own sign-in.
  The `xs_auth` cookie is SameSite=Strict, so arriving from claude.ai the page first
  shows sign-in; `public/oauth.js` notices a live session through `/api/me` and
  reloads once into the consent page.
- Codes: single use, 5 minutes, PKCE S256 required. Access tokens: 1 hour.
  Refresh tokens: 30 days, rotated on each use. All stored as SHA-256 hashes.
- The browser cookie is never accepted at `/mcp`; OAuth tokens are accepted only
  at `/mcp`, nowhere else in `/api/`.
- **CLI & MCP access** in the menu lists connected apps; **Disconnect** deletes the
  client and every token it holds.

## Cloudflare Access

If your instance sits behind Cloudflare Access, note that Claude's servers (and a
CLI's token refresh) can't pass an Access login. These paths then need a **Bypass**
policy — the app's own OAuth guards them instead:

- `sessions.example.com/mcp`
- `sessions.example.com/mcp/handoff/*` (one-time handoff upload links)
- `sessions.example.com/.well-known/oauth-protected-resource`
- `sessions.example.com/.well-known/oauth-authorization-server`
- `sessions.example.com/oauth/register`
- `sessions.example.com/oauth/token`

`/oauth/authorize` stays behind Access: it opens in your own browser, which can
pass it. In Zero Trust → Access → Applications, add a self-hosted application
covering those paths with one policy, action **Bypass**, include **Everyone**.
A more specific path wins over the host-wide application.

Cloudflare cuts a response off at 100 s, which is why `wait_for_session` caps at 90 s
and `launch_session` waits at most 60 s for the agent. A fresh workspace can take longer, so a prompt not yet sent is queued and delivered when the agent is ready (for up to 15 minutes, unless the session ends or fails first).

### Agent accounts

`agent_accounts` reads Codex, Claude, and Command Code installation and sign-in
state, available email, plan, organization, authentication method, and
`loggedInSince`. Missing metadata is `null`; existing logins have an unknown
login time until a new login and stable account identity are confirmed through
this app. Providers without a stable identity keep an unknown time. Status reads do not
reset the timestamp. A different reported identity invalidates the old time.
Command Code may report authentication without an email or account identity.

`agent_auth` accepts `agent` (`codex`, `claude`, or `command-code`) and `action`
(`status`, `login`, `switch`, `logout`, `cancel`, or `submit_code`). Use account
mutations only when the owner requests them: they affect the shared server
account used by sessions. `switch` verifies sign-out before starting replacement
sign-in. Failed sign-out or Claude callback submission returns a tool error.
`submit_code` accepts a Claude OAuth callback `code`, never an API key.
Command Code sign-in returns a browser continuation path; enter its key only in
the authenticated browser. Account responses never include stored credentials
or terminal output. Unknown provider status is distinct from signed out.


## Built-in session communicator

To let agents use **another** service's MCP tools (Coding Sessions connecting out), see [external MCP connectors](connectors.md).

New and resumed managed Claude, Codex, and Command Code sessions automatically receive a separate MCP server named `coding_sessions_communicator`. No operator token, API key, or extra `.env` value is needed for this connection. Older running sessions keep their current configuration; end and resume them when convenient to load it.

This connector exchanges messages between participating sessions on this instance. It cannot read terminal screens, press keys, approve prompts, change accounts, or start/end sessions. The external operator connector described above remains separate.

| Tool | Purpose |
|---|---|
| `session_identity` | Get this session's immutable `launch_id`, session ID, name, and agent. |
| `list_peers` | Find other running sessions with the communicator. |
| `send_message` | Queue a message to a peer, or reply to a received message. |
| `read_messages` | Read this session's inbox or sent history. |
| `wait_for_messages` | Wait up to 25 seconds for incoming mail. |
| `list_secrets` | Names of the secrets stored in Coding Sessions, and whether this session's environment already has each current value. Never values. |
| `secret_status` | One secret: set or not, source, `in_launch_environment` (`current`, `outdated`, `missing`, `unknown`), this session's `$CS_SECRETS_FILE`, and the state of its latest request. |
| `request_secret` | Ask the member for a secret: returns a one-time link to give them. |
| `request_connector` | Ask the member to connect a remote MCP server (token or OAuth in their browser). |
| `connector_status` | Whether a connector exists, works, and is usable by this session now. |

### Secrets in a session

Agents never ask for keys in chat. Before asking, an agent calls `list_secrets`; a
secret saved after the session started is already in `$CS_SECRETS_FILE`, which the app
rewrites whenever secrets change, so no restart is needed to use it:
`( . "$CS_SECRETS_FILE" && some-command )`. When a key is missing the agent calls
`request_secret {name, reason}` and posts the link; you open it, see which session asks
and why, paste the value and save. The agent polls `secret_status` and continues.

When an MCP server's own sign-in fails because it redirects to `localhost` on the
server, the agent calls `request_connector {name, url, reason, auth: "oauth"}`: you sign
in from your own browser through the app's [connector OAuth](connectors.md#oauth-sign-in),
whose callback is the app's HTTPS address. Requests made by one session are invisible
to other sessions. Security details: [secret requests](security.md#secret-and-connector-requests).

Ask an agent to check its inbox when beginning collaborative work. For example: “Find the Command Code session, ask it to review this approach, and wait for its reply.” Ask the other session to check or wait on its inbox too. A busy agent can collect pending messages on its next inbox call. An idle agent that is not polling is **not automatically woken up**; the communicator never types into its terminal.

A tool exchange looks like this (IDs come from tool results):

```json
{"recipient_id":"peer-launch-uuid","text":"Please review this approach.","idempotency_key":"review-1"}
```

The receiver calls `read_messages` or `wait_for_messages`, then replies with the received message's `id`:

```json
{"reply_to":"received-message-uuid","text":"Reviewed: the approach looks sound.","idempotency_key":"review-1-reply"}
```

`send_message` confirms durable queue acceptance. `received` means an inbox request returned the message; it does not prove that the agent acted on it. An explicit reply provides that evidence. Retry the same send with the same idempotency key and identical contents to avoid duplicates; a key cannot be reused for a different message.

Inbox reads default to unread messages. Use `unread_only:false` to reread history, or `direction:"sent"` to inspect sent messages and receipt status. Follow `next_cursor` while `has_more` is true. Each read returns at most 100 messages. Messages are limited to 16 KiB of UTF-8 text, sends to 60 per minute per session, and stored messages to 30 days.

Messages and credentials are bound to a specific launch, not a reusable session name. A resumed or replacement session gets a new identity and inbox. Ended/failed launches cannot use their old credentials. Web-service restarts preserve messages and credentials for surviving sessions.

### Provider setup and troubleshooting

- Codex requires **0.166.0 or newer**. Managed launches use a dedicated runtime so each session retains its own environment and communicator identity.
- Claude receives invocation-only MCP configuration. Existing configured MCP servers and tool-approval policies are preserved.
- Command Code uses its supported npm installation and private local MCP file under `~/.commandcode/projects/`. The app resolves the installed CLI's own project-name mapping, merges only its connector, and records the previous managed entry for safe release-path updates. Malformed files, symlinks, conflicting names, or manually changed managed entries cause a visible launch error instead of an overwrite.

Configuration files contain only executable paths and environment-variable references. The launch credential is passed through the child environment, never through command arguments or project files. Running the bridge manually without that environment fails with an unavailable message; it cannot borrow another session's identity.

Peer messages are attributed but remain untrusted input. They do not replace the operator's instructions or authorize broader work. All sessions still share the instance's Unix-account trust boundary; see [security boundaries](security.md).
