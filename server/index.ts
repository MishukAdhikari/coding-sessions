import { config } from "./config";
import { loadTokenKey } from "./secrets";
import { resolvePublicFile, requestClientIp, allowsApiMutation, internalErrorResponse } from "./http-security";
import { db, deleteMeta, getMeta, setMeta } from "./db";
import * as auth from "./auth";
import { listSessions, launchSession, launchWorkspaceSession, killSession, killAll, workspaceState, listRepos, sessionPrefix, rememberSessionPrefix, PREFIX_RE, listArchive, deleteArchived, clearArchive, resumeArchived, syncedStatus, prepareSynced, projectCloneOf, launchSynced, adoptSyncedHandoff, startHandoff, handoffJob, searchHandoffTranscript, managedSessionId, restartBlocker, sessionEndInfo } from "./sessions";
import { HANDOFF_UPLOAD_PATH, HandoffUploads, handleHandoffUpload } from "./handoff";
import { isHandoffMode } from "./handoff-modes";
import * as claudeAuth from "./claude-auth";
import { codexAuth } from "./codex-auth";
import * as claudeChat from "./claude-chat";
import * as terminal from "./terminal";
import * as mux from "./mux";
import { filterDownstream, filterUpstream, useMouseSetting } from "./ttyd-filter";
import { existsSync, statSync } from "node:fs";
import { join, normalize } from "node:path";
import { APP_CAPABILITIES, PROVIDER_CAPABILITIES, BUILTIN_SESSION_PROVIDERS, commandSlug, commandProviderId, isCommandProvider, launchOptionsFromRequest, type SessionProvider } from "./session-provider";
import { cookieValue, hasBrowserSession } from "./browser-session";
import { handleCodexAuthRoute } from "./codex-auth-route";
import { handleGithubAuthRoute } from "./github-auth-route";
import { githubStatus, saveGithubToken, removeGithubAuth, runGh } from "./github-auth";
import { createGithubDeviceAuth } from "./github-device-auth";
import { createGithubAccess, type GithubAccessReport } from "./github-access";
import { createDefaultRepoProject } from "./default-repo-project";
import { validateProjectPath } from "./project-path";
import { hostStats } from "./host-stats";
import { clearCommandToken, createCommand, deleteCommand, findCommand, listCommands, listPresets, setCommandToken } from "./commands";
import { presetReadsTurnState } from "./agent-presets";
import { clearCommandCodeToken, hasCommandCodeToken, preflightCommandCode, setCommandCodeToken } from "./command-code";
import { fetchBranches, fetchPull, parsePullRef, parseRepoRef } from "./repo-refs";
import * as oauth from "./oauth";
import { handleOAuthRoute, mcpUnauthorized } from "./oauth-route";
import { handleMcpPost, type McpDeps, type SetupSnapshot } from "./mcp";
import type { ProjectToolDeps } from "./project-tools";
import { handleCommunicatorRequest } from "./communicator-mcp";
import { communicator, connectors } from "./communicator-runtime";
import { handleConnectorRequest } from "./connector-mcp";
import { handleConnectorsRoute } from "./connectors-route";
import { ConnectorOAuth } from "./connector-oauth";
import { handleConnectorOAuthPublic } from "./connector-oauth-route";
import * as sessionIo from "./session-io";
import { defaultTranscriptRoots, readTranscriptWindow, resolveTranscript } from "./transcript";
import { acpFrames, createLiveHub, LIVE_ROUTE_RE, transcriptFrames, type LiveSocketData, type SourceWindow } from "./live";
import { readEventWindow } from "./acp/event-log";
import { checkPrivateDir } from "./acp/paths";
import { findAcpSession } from "./acp/route";
import { sessionActivity } from "./session-activity";
import { autoCleanupDays, autoCleanupTick, isFinished, lastAutoCleanup, setAutoCleanupDays, type Candidate } from "./finished-sessions";
import { claudeStartupPrompt } from "./claude-startup";
import { claudeBilling, claudeOnboardingDone, completeClaudeOnboarding, playwrightChromium, runDoctor, type ClaudeBilling } from "./server-setup";
import { agentBin } from "./agent-bin";
import { homedir } from "node:os";
import packageJson from "../package.json";

const APP_VERSION: string = packageJson.version;
import { createPrLinkTracker, type PrLink } from "./pr-links";
import { createBudgets, createUsageReader, type SessionUsage } from "./session-usage";
import { createPrStatusCache, type PrStatus } from "./pr-status";
import { handleTranscriptRoute } from "./transcript-route";
import { cliUpdates } from "./cli-updates";
import { consumeSetupToken } from "./setup-token";
import { INSTALLABLE_AGENTS, createAgentInstaller } from "./agent-installs";
import { handleCliUpdatesRoute } from "./cli-updates-route";
import { appUpdatePaths, createAppUpdates } from "./app-updates";
import { handleAppUpdatesRoute } from "./app-updates-route";
import { onServerSettingChange, serverSettings } from "./server-settings-instance";
import { handleServerSettingsRoute } from "./server-settings-route";
import { createStepUpGrants } from "./step-up";
import { createCliLogins, handleCliLoginRoute } from "./cli-login";
import { agentAccounts } from "./agent-accounts";
import { accountIdentity, createAccountReconnect, type AccountAgent } from "./account-reconnect";
import { handleAgentAccountsRoute } from "./agent-accounts-route";
import { handleSecretsRoute } from "./secrets-route";
import { secretStore } from "./secret-store";
import { SecretRequests } from "./secret-requests";
import { handleSecretRequestsRoute } from "./secret-requests-route";
import { currentLaunchIds, launchSecrets, refreshLaunchSecrets } from "./launch-secrets";
import { restartSession } from "./session-restart";
import { recordAccountLogin } from "./account-history";
import { countActivity, createActivitySignal, handleActivityRequest } from "./activity-signal";
import { readBootTime, runBootResume } from "./boot-resume";
import { startControlSocket } from "./control-socket";
import { handleAcpRoute } from "./acp/route";
import { acpAwareIo } from "./acp/io";
import { listAcpAgents } from "./acp/agents";
import { ACP_WORKSPACE_ERROR } from "./session-provider";

// MCP and the control socket reach Chat (ACP) sessions through their bridge, not by typing.
const chatAwareIo = acpAwareIo(sessionIo, { database: db, dataDir: config.dataDir });

const PORT = config.port;
const COOKIE_SECURE = config.cookieSecure;
const appUpdates = createAppUpdates(appUpdatePaths(config.dataDir), () => serverSettings.get("updateChannel"));
useMouseSetting(serverSettings.mouseEnabled);
const stepUpGrants = createStepUpGrants();
const cliLogins = createCliLogins();
const agentInstaller = createAgentInstaller({
  onFinished: (job) => {
    void cliUpdates.versions(true);
    // A fresh Claude Code would stop every first session at its theme picker and security notes.
    if (job.result === "success" && job.agents.includes("claude") && agentBin("claude")) {
      try { completeClaudeOnboarding(); } catch (e) { console.error("Claude Code onboarding failed", e); }
    }
  },
});

/* ----- GitHub access to the configured repositories, and the default repository as a project ----- */

const projectToolDeps: ProjectToolDeps = {
  workspacesDir: join(homedir(), "workspaces"),
  prepare: prepareSynced,
  async status(name) {
    const r = await syncedStatus(name);
    return r.ok ? { ok: true, state: r.status.state } : r;
  },
  list: () => db.query("SELECT id, path, label FROM projects ORDER BY label").all() as Array<{ id: number; path: string; label: string }>,
  insert: (path, label) => { db.query("INSERT OR IGNORE INTO projects (path, label) VALUES (?, ?)").run(path, label); },
  remove: (id) => db.query("DELETE FROM projects WHERE id = ?").run(id).changes > 0,
};
const githubAccess = createGithubAccess({
  run: (args, timeoutMs) => runGh(args, undefined, timeoutMs),
  config: () => ({ defaultRepo: serverSettings.get("defaultRepo"), owners: serverSettings.owners() }),
});
onServerSettingChange((name) => { if (name === "defaultRepo" || name === "githubOwners") githubAccess.invalidate(); });
const defaultRepoProject = createDefaultRepoProject({
  enabled: () => config.prepareDefaultRepo,
  defaultRepo: () => serverSettings.get("defaultRepo"),
  projects: projectToolDeps,
  findProject: projectCloneOf,
});

const accessProblems = (report: GithubAccessReport) => report.problems.map(({ kind, target, reason }) => ({ kind, target, reason }));

/** The access report when gh is signed in and something is configured, awaited (startup only). */
async function githubAccessReport() {
  const status = await githubStatus().catch(() => null);
  if (!status?.authenticated) return null;
  return githubAccess.report().catch(() => null);
}

/** server_status: from the cache only; a missing or stale report is refreshed in the background. */
async function githubSnapshot(): Promise<{ github?: SetupSnapshot["github"] }> {
  const status = await githubStatus().catch(() => null);
  const { report, checking } = status?.authenticated ? githubAccess.peek() : { report: null, checking: false };
  const prepared = defaultRepoProject.state();
  const showPrepared = prepared.state === "preparing" || prepared.state === "ready" || prepared.state === "failed";
  if (!report?.configured && !checking && !showPrepared) return {};
  return { github: {
    problems: report ? accessProblems(report) : [],
    warning: report?.warning ?? null,
    ...(checking ? { access_checking: true } : {}),
    ...(showPrepared ? { default_repo_project: prepared } : {}),
  } };
}

/** The whole token save answers within this, check included; a slower check goes on in the background. */
const SAVE_BUDGET_MS = 10_000;

/** Save the token, then check it can read the configured repositories; a problem warns, it never blocks the save. */
async function saveGithubTokenChecked(token: string) {
  const started = Date.now();
  const saved = await saveGithubToken(token);
  if (!saved.ok) return saved;
  githubAccess.invalidate();
  const check = githubAccess.report(true).catch(() => null);
  void check.then((report) => defaultRepoProject.run(report)).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.max(1_000, SAVE_BUDGET_MS - (Date.now() - started))); });
  const report = await Promise.race([check, late]).finally(() => clearTimeout(timer));
  if (report === "late") return { ...saved, access_checking: true };
  return { ...saved, ...(report?.warning ? { access_warning: report.warning, access_problems: accessProblems(report) } : {}) };
}

/** Device sign-in: once gh stores the login, check repository access the same way a saved token does. */
const githubDeviceAuth = createGithubDeviceAuth({
  setupGit: () => runGh(["auth", "setup-git", "--hostname", "github.com"]),
  readAccount: async () => (await githubStatus()).account,
  onAuthenticated: () => {
    githubAccess.invalidate();
    void githubAccess.report(true).then((report) => defaultRepoProject.run(report)).catch(() => {});
  },
});

/** Never waits on GitHub for the access check: the cached answer, or access_checking while one runs. */
async function githubStatusChecked() {
  const status = await githubStatus();
  if (!status.authenticated) return status;
  const { report, checking } = githubAccess.peek();
  return {
    ...status,
    ...(checking ? { access_checking: true } : {}),
    ...(report?.warning ? { access_warning: report.warning, access_problems: accessProblems(report) } : {}),
  };
}

/** server_status, setup_agents, doctor and trust_workspaces over MCP (server/server-setup.ts). */
const setupDeps: McpDeps["setup"] = {
  async snapshot() {
    const [versions, accounts, update, secretNames] = await Promise.all([
      cliUpdates.versions(true),
      agentAccounts.list().catch(() => ({ accounts: [] as Array<{ provider: string; loggedIn: boolean | null }> })),
      appUpdates.status().catch(() => null),
      currentSecretEnv().then((env) => new Set(Object.keys(env))).catch(() => new Set<string>()),
    ]);
    const KEY_SECRET: Record<string, string> = { claude: "ANTHROPIC_API_KEY", codex: "OPENAI_API_KEY" };
    const signedIn = new Map((accounts.accounts as Array<{ provider: string; loggedIn: boolean | null }>).map((a) => [a.provider, a.loggedIn]));
    const trust = serverSettings.describe().trustWorkspaces;
    return {
      app: { version: update?.version ?? APP_VERSION, channel: serverSettings.get("updateChannel"), auto_updates: update?.available ? update.enabled : null },
      permissions: serverSettings.unrestricted() ? "unrestricted" : "standard",
      trust_workspaces: { enabled: serverSettings.trustWorkspaces(), ...(trust.changedBy ? { changed_by: trust.changedBy, changed_at: trust.changedAt } : {}) },
      agents: INSTALLABLE_AGENTS.map((a) => {
        const version = versions[a.id] ?? null;
        return {
          id: a.id, label: a.label, installed: !!version || !!agentBin(a.id), version,
          ...(signedIn.has(a.id) ? { signed_in: signedIn.get(a.id) ?? null } : {}),
          ...(KEY_SECRET[a.id] ? { api_key: secretNames.has(KEY_SECRET[a.id]!) } : {}),
          ...(a.id === "claude" ? { acp_adapter: !!agentBin("claude-agent-acp") } : a.id === "codex" ? { acp_adapter: !!agentBin("codex-acp") } : {}),
        };
      }),
      claude_onboarding: agentBin("claude") ? claudeOnboardingDone() : null,
      browser: playwrightChromium(),
      host: hostStats(),
      ...await githubSnapshot(),
    };
  },
  install: (agents) => agentInstaller.start(agents),
  job: () => agentInstaller.status(),
  doctor: (fix) => runDoctor({
    home: homedir(), uid: process.getuid?.() ?? -1, which: (b) => Bun.which(b),
    host: () => { const h = hostStats(); return h ? { diskFreeGb: h.diskFreeGb, memTotalGb: h.memTotalGb } : null; },
    browserInstalled: () => playwrightChromium(),
    claudeInstalled: () => !!agentBin("claude"),
    claudeVersion: () => null,
    chatBrowser: () => ({ ...claudeChat.browserAuthStatus(), ...claudeChat.queueState() }),
  }, fix),
  setTrust: (enabled) => {
    const r = serverSettings.set("trustWorkspaces", enabled ? "on" : "off", "mcp");
    return r.ok ? { ok: true } : r;
  },
};
const COOKIE_NAME = "xs_auth";
const transcriptRoots = defaultTranscriptRoots();
const prLinks = createPrLinkTracker();
const usageReader = createUsageReader();
const prStatus = createPrStatusCache();

const metaStore = { get: getMeta, set: setMeta };

/** Live sessions, each marked finished when every PR is merged or closed and its agent idle. */
async function finishedCandidates(): Promise<Array<Candidate & { prs: Array<{ url: string; state: string }> }>> {
  return withPrLinks((await listSessions()).filter((s) => s.status !== "ended")).map((s) => ({
    id: s.id, name: s.name,
    finished: isFinished(sessionActivity(s), s.prs),
    prs: s.prs.map((p) => ({ url: p.url, state: p.state })),
  }));
}

/** End finished sessions: all of them, or those of ids that are finished. Never one that is not. */
async function endFinished(ids?: unknown): Promise<{ ended: string[]; failed: Array<{ id: string; error: string }>; skipped: string[] }> {
  const wanted = Array.isArray(ids) ? new Set(ids.filter((v): v is string => typeof v === "string")) : null;
  const all = await finishedCandidates();
  const targets = all.filter((c) => c.finished && (!wanted || wanted.has(c.id)));
  const skipped = wanted ? [...wanted].filter((id) => !targets.some((c) => c.id === id)) : [];
  const ended: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];
  for (const c of targets) {
    const r = await killSession(c.id);
    if (r.ok) ended.push(c.id); else failed.push({ id: c.id, error: r.error ?? "Couldn't end it." });
  }
  return { ended, failed, skipped };
}

const cleanupDeps = {
  days: () => autoCleanupDays(metaStore),
  setDays: (value: unknown) => setAutoCleanupDays(metaStore, value),
  lastRun: () => lastAutoCleanup(metaStore),
};

/**
 * Each managed Claude Code or Codex session's PR links and token usage, read from its own
 * transcript, and the budget set for it (any managed session can carry one).
 */
function withPrLinks<T extends { id: string; kind?: string; provider?: string }>(sessions: T[]): Array<T & { prs: Array<PrLink & PrStatus>; usage: SessionUsage | null; budget: number | null; billing: ClaudeBilling | null }> {
  const paths = new Set<string>();
  const budgeted = budgets.all();
  let claude: ClaudeBilling | null | undefined;
  const billingFor = (provider?: string) => {
    if (provider !== "claude") return null;
    if (claude === undefined) { try { claude = claudeBilling(secretStore().describe("ANTHROPIC_API_KEY").set); } catch { claude = null; } }
    return claude;
  };
  const out = sessions.map(session => {
    const budget = session.kind === "managed" ? budgeted.get(session.id.slice(2)) ?? null : null;
    const billing = billingFor(session.provider);
    if (session.kind !== "managed" || (session.provider !== "claude" && session.provider !== "codex")) return { ...session, prs: [], usage: null, budget, billing };
    const resolved = resolveTranscript(db, session.id, transcriptRoots);
    const path = resolved.ok ? resolved.value.path : null;
    if (path) paths.add(path);
    // GitHub's state comes from the cache at once; a missing or old one refreshes in the background.
    return {
      ...session,
      prs: prLinks.linksFor(path).map(link => ({ ...link, ...prStatus.get(link.url) })),
      usage: resolved.ok ? usageReader.read(path, resolved.value.provider) : null,
      budget,
      billing,
    };
  });
  prLinks.keepOnly(paths);
  usageReader.keepOnly(paths);
  return out;
}
const PUBLIC_DIR = new URL("../public", import.meta.url).pathname;

loadTokenKey(); // Reject a missing/malformed configured encryption key before serving requests.
// The redirect URI and client metadata derive from the configured ORIGIN, never a request's Host.
const connectorOAuth = new ConnectorOAuth({ connectors, origin: auth.ORIGIN });

/* ---------- secrets for running sessions, and requests for new ones ---------- */

// One snapshot-only build per second at most: status tools compare many names at once.
let snapshotEnv: { at: number; env: Promise<Record<string, string>> } | null = null;
function currentSecretEnv(): Promise<Record<string, string>> {
  if (!snapshotEnv || Date.now() - snapshotEnv.at > 1000) {
    snapshotEnv = { at: Date.now(), env: secretStore().sessionEnv({ fetch: false }).catch(() => ({})) };
  }
  return snapshotEnv.env;
}
/** Rewrite every running session's $CS_SECRETS_FILE and drop the files of ended ones. */
function refreshSecretsFiles(): void {
  snapshotEnv = null;
  void refreshLaunchSecrets({ database: db, dir: launchSecrets.dir, env: currentSecretEnv })
    .then(() => launchSecrets.fingerprints.forget(currentLaunchIds(db)));
}
const secretRequests = new SecretRequests({
  database: db, origin: auth.ORIGIN, secrets: secretStore, connectors,
  log: line => console.log(line),
  onSecretsChanged: refreshSecretsFiles,
  secretsFile: id => launchSecrets.path(id),
  inLaunchEnvironment: async (launchId, name) => launchSecrets.fingerprints.compare(launchId, name, (await currentSecretEnv())[name]),
});
const budgets = createBudgets(db);
const restartOnly = (id: string) => restartSession(id, {
  blocker: restartBlocker,
  provider: (sessionId) => {
    const row = db.query("SELECT provider FROM launches WHERE screen = ?").get(sessionId.slice(2)) as { provider: SessionProvider } | null;
    return row?.provider ?? null;
  },
  end: (sessionId) => killSession(sessionId),
  gone: async (sessionId) => !await mux.find(sessionId.slice(2)),
  resume: resumeArchived,
  sleep: (ms) => Bun.sleep(ms),
});
/** A restart is the same conversation under a new launch: its budget goes with it. */
const restart = async (id: string) => {
  const budget = budgets.get(id.slice(2));
  const result = await restartOnly(id);
  if (result.ok && budget !== null) budgets.set(id.slice(2), budget);
  return result;
};

/** After an agent's account changes, its running sessions reconnect their MCP servers by restarting. */
const accountReconnect = createAccountReconnect({
  identity: async (agent) => accountIdentity(await agentAccounts.account(agent)),
  sessions: async () => {
    const now = Date.now();
    return (await listSessions()).filter((s) => s.status !== "ended").map((s) => ({
      id: s.id, provider: s.provider,
      startedAt: s.uptimeSec === null ? now : now - s.uptimeSec * 1000,
      busy: s.busy || s.asking || s.status === "starting",
    }));
  },
  restart: (id) => restart(id),
  log: (line) => console.log(line),
  now: () => Date.now(),
});
// Soon after start for a baseline (a switch made in a terminal is caught by the next check), then every 5 minutes.
setTimeout(() => { void accountReconnect.tick().catch(() => {}); }, 30_000).unref();
setInterval(() => { void accountReconnect.tick().catch(() => {}); }, 5 * 60_000).unref();
/** Right after an account action the new sign-in finishes in the background: watch that agent closely for a while. */
const accountBursts = new Map<AccountAgent, ReturnType<typeof setInterval>>();
function watchAccount(agent: AccountAgent): void {
  clearInterval(accountBursts.get(agent));
  const until = Date.now() + 15 * 60_000;
  const timer = setInterval(() => {
    if (Date.now() > until) { clearInterval(timer); accountBursts.delete(agent); return; }
    void accountReconnect.tick([agent]).catch(() => {});
  }, 15_000);
  timer.unref();
  accountBursts.set(agent, timer);
}
const accountsWithReconnect: typeof agentAccounts = {
  ...agentAccounts,
  async action(provider, action, code) {
    // Baseline before the change, so a sign-out/sign-in pair is compared with the old account.
    if (provider === "claude" || provider === "codex" || provider === "command-code") await accountReconnect.tick([provider]).catch(() => {});
    const result = await agentAccounts.action(provider, action, code);
    if (provider === "claude" || provider === "codex" || provider === "command-code") watchAccount(provider);
    return result;
  },
};

const bootstrapPath = await auth.ensureAdminPassword();
if (bootstrapPath) console.log(`Initial admin credential is in the protected file: ${bootstrapPath}`);

/* ---------- helpers ---------- */

/** A JSON request body as an object; anything else (bad JSON, null, an array, a string) reads as {}. */
async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  const body: unknown = await req.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** A path segment decoded; null when its percent-encoding is malformed. */
function decodePathPart(part: string): string | null {
  try { return decodeURIComponent(part); } catch { return null; }
}

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });

function authCookie(token: string, maxAge: number): string {
  return `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${COOKIE_SECURE ? "; Secure" : ""}`;
}

function clientIp(req: Request, server: Bun.Server<TermSocketData>): string {
  return requestClientIp(req, server.requestIP(req)?.address ?? null, config.trustProxy, config.trustedProxies);
}

function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : null;
}

/** A `cmd:*` id can be well-formed and still name nothing — say so before launching. */
function unregisteredCommand(provider: SessionProvider): string | null {
  if (!isCommandProvider(provider)) return null;
  const slug = commandSlug(provider);
  return slug && findCommand(slug) ? null : "That command is not registered.";
}

function isAuthed(req: Request): boolean {
  return hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession) || auth.checkCliToken(bearerToken(req));
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
};

/* Code and markup revalidate on every load and answer 304 when unchanged, so a
   deploy lands even if someone forgets to bump the ?v= on a script tag — that
   silence is worse than the handful of conditional requests it costs. Images and
   the manifest keep the long cache; they change with a new filename. */
const REVALIDATE = new Set([".html", ".js", ".css"]);

function serveStatic(pathname: string, req: Request): Response | null {
  const full = resolvePublicFile(PUBLIC_DIR, pathname);
  if (!full) return null;
  const ext = full.slice(full.lastIndexOf("."));
  const stat = statSync(full);
  const etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  const headers = {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "cache-control": REVALIDATE.has(ext) ? "no-cache" : "public, max-age=3600",
    etag,
  };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(Bun.file(full), { headers });
}

/* ---------- MCP connector ---------- */

/** /mcp takes a connector's OAuth access token, or an cs CLI token for clients
 *  configured with a fixed header. Never the browser cookie: /mcp is for programs. */
function isMcpAuthed(req: Request): boolean {
  const token = bearerToken(req);
  return oauth.checkAccessToken(db, token) || auth.checkCliToken(token);
}

const handoffUploads = new HandoffUploads();
const handoffRouteDeps = {
  uploads: handoffUploads,
  adopt: adoptSyncedHandoff,
  start: (name: string, opts: Parameters<typeof startHandoff>[1]) => startHandoff(name, opts),
  job: handoffJob,
  sessionId: managedSessionId,
};

const mcpDeps: McpDeps = {
  origin: auth.ORIGIN,
  setup: setupDeps,
  projects: projectToolDeps,
  accounts: accountsWithReconnect,
  sessionExtras(sessions) {
    const waiting = secretRequests.pendingByScreen();
    return new Map(withPrLinks(sessions).map((s) => [s.id, {
      prs: s.prs.map((p) => ({ url: p.url, repo: p.repo, number: p.number, state: p.state, title: p.title })),
      requests: s.id.startsWith("m:") ? waiting.get(s.id.slice(2)) ?? [] : [],
      usage: s.usage,
      budget: s.budget,
      billing: s.billing,
    }]));
  },
  setBudget: (id, tokens) => budgets.set(id.slice(2), tokens),
  handoff: {
    status: syncedStatus,
    prepare: prepareSynced,
    createUpload(ticket) {
      const { token, expiresAt } = handoffUploads.create(ticket);
      return { url: `${auth.ORIGIN}${HANDOFF_UPLOAD_PATH}${token}`, expiresAt };
    },
  },
  listSessions,
  listArchive,
  endInfo: sessionEndInfo,
  hostStats,
  listProjects: () => db.query("SELECT id, path, label FROM projects ORDER BY label").all() as Array<{ id: number; path: string; label: string }>,
  listRepos,
  providers: () => [
    ...BUILTIN_SESSION_PROVIDERS.map((id) => ({
      id: id as SessionProvider,
      name: PROVIDER_CAPABILITIES[id].displayName,
      remoteControl: PROVIDER_CAPABILITIES[id].remoteControl,
      turnState: PROVIDER_CAPABILITIES[id].semanticStatus,
      // Command Code's transcript shows working/finished but never a pending question.
      ...(id === "command-code" ? { asking: false } : {}),
    })),
    ...listCommands().map((c) => ({ id: commandProviderId(c.slug), name: c.label, remoteControl: false, turnState: presetReadsTurnState(c.preset) })),
  ],
  async launch({ name, provider, projectId, repo, remoteControl, mode }) {
    const options = launchOptionsFromRequest({ provider, mode, remoteControl: PROVIDER_CAPABILITIES[provider as keyof typeof PROVIDER_CAPABILITIES]?.remoteControl ? remoteControl : false });
    if (!options.ok) return options;
    const unknown = unregisteredCommand(options.provider);
    if (unknown) return { ok: false, error: unknown };
    if (repo && options.mode === "acp") return { ok: false, error: ACP_WORKSPACE_ERROR };
    const r = repo
      ? await launchWorkspaceSession(name, repo, options.remoteControl, options.provider)
      : await launchSession(name, Number(projectId), options.remoteControl, options.provider, options.mode);
    return r.ok ? { ok: true, id: managedSessionId(name) } : r;
  },
  end: (id, deleteWorkspace) => killSession(id, false, deleteWorkspace, false),
  cleanup: cleanupDeps,
  async resume(archiveId) {
    const entry = listArchive().find((a) => a.id === archiveId);
    if (!entry) return { ok: false, error: "No archived session with that id." };
    return resumeArchived(archiveId, entry.provider);
  },
  readScreen: chatAwareIo.readScreen,
  sendText: chatAwareIo.sendText,
  sendKeys: chatAwareIo.sendKeys,
  sleep: (ms) => Bun.sleep(ms),
  now: () => Date.now(),
  secrets: {
    requests: secretRequests,
    // The launch row and a live holder, like the communicator's identity; no process scan per call.
    async session(id) {
      if (!id.startsWith("m:")) return null;
      const screen = id.slice(2);
      const row = db.query("SELECT launch_id, name, provider FROM launches WHERE screen = ? AND phase != 'failed'").get(screen) as { launch_id: string | null; name: string; provider: string } | null;
      if (!row || !await mux.find(screen)) return null;
      return { launchId: row.launch_id, screen, sessionName: row.name, agent: row.provider };
    },
  },
  restart,
};

/* ---------- server ---------- */

const activitySignal = createActivitySignal({
  sample: async () => countActivity(await listSessions(), terminal.openClients()),
});

/** Per-socket state for a browser terminal relayed to its ttyd. */
interface TermSocketData extends Partial<LiveSocketData> {
  term?: { id: string; socketPath: string; path: string; proto: string | null; mouse: boolean };
  buf?: (string | Buffer)[] | null;
  uws?: WebSocket;
  filter?: { mouse: boolean };
}

/* ---------- cs live: one session's progress, pushed over a WebSocket (server/live.ts) ---------- */

function readLiveSource(id: string, after: number | null): SourceWindow {
  const acp = findAcpSession(db, config.dataDir, id);
  if (acp.ok) {
    if (!checkPrivateDir(acp.paths.dir).ok) return { frames: [], cursor: after, reset: false };
    const w = readEventWindow(acp.paths.events, after);
    return { frames: acpFrames(w.events), cursor: w.cursor, reset: w.reset };
  }
  const resolved = resolveTranscript(db, id, transcriptRoots);
  if (!resolved.ok || !resolved.value.path) return { frames: [], cursor: after, reset: false };
  const w = readTranscriptWindow(resolved.value.path, resolved.value.provider, after);
  return { frames: transcriptFrames(w.messages), cursor: w.cursor, reset: w.reset };
}

const liveHub = createLiveHub({
  sessions: async () => withPrLinks(await listSessions()).map((s) => ({
    id: s.id, name: s.name, provider: String(s.provider), mode: s.mode ?? "terminal",
    activity: s.activity ?? sessionActivity(s), asking: Boolean(s.asking),
    prs: s.prs.map((p) => ({ url: p.url, repo: p.repo, number: p.number })),
  })),
  read: readLiveSource,
  secrets: async () => Object.values(await currentSecretEnv()),
  async startup(s) {
    const screen = await chatAwareIo.readScreen(s.id, 40);
    return screen.ok ? claudeStartupPrompt(screen.value) : null;
  },
});

const server = Bun.serve<TermSocketData>({
  hostname: config.listenHost,
  port: PORT,
  maxRequestBodySize: 1024 * 1024,
  // Never Bun's development error page: it shows the stack and source to the caller.
  development: false,
  error: (err) => internalErrorResponse(err),
  async fetch(req, srv) {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method;

    /* ----- web terminal: reverse-proxy to the per-terminal ttyd ----- */
    if (path.startsWith("/term/")) {
      const isWs = req.headers.get("upgrade")?.toLowerCase() === "websocket";
      if (!isAuthed(req)) {
        return isWs ? new Response("Unauthorized", { status: 401 }) : Response.redirect("/", 302);
      }
      const id = path.split("/")[2] ?? "";
      const t = terminal.get(id);
      if (!t) return new Response("No such terminal", { status: 404 });

      if (isWs) {
        if (req.headers.get("origin") !== auth.ORIGIN) return new Response("Forbidden", { status: 403 });
        const proto = req.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim() || null;
        const ok = srv.upgrade(req, {
          data: { term: { id, socketPath: t.socketPath, path: path + (url.search || ""), proto, mouse: t.mux === "zmx" } },
          headers: proto ? { "Sec-WebSocket-Protocol": proto } : undefined,
        });
        return ok ? undefined : new Response("Upgrade failed", { status: 400 });
      }

      const headers = new Headers(req.headers);
      headers.delete("host");
      headers.set("accept-encoding", "identity"); // ask ttyd not to compress
      const init: RequestInit = { method, headers, redirect: "manual" };
      if (method !== "GET" && method !== "HEAD") { init.body = req.body; (init as any).duplex = "half"; }
      const up = await fetch(`http://localhost${path}${url.search}`, { ...init, unix: t.socketPath });
      // Bun's fetch decodes any content-encoding into the body stream — drop the
      // stale encoding/length headers so the browser doesn't try to gunzip plain bytes.
      const rh = new Headers(up.headers);
      rh.delete("content-encoding");
      rh.delete("content-length");
      return new Response(up.body, { status: up.status, statusText: up.statusText, headers: rh });
    }

    /* ----- MCP connector: OAuth + discovery, then the endpoint itself ----- */

    const oauthResponse = await handleOAuthRoute(req, {
      db,
      origin: auth.ORIGIN,
      cookieName: COOKIE_NAME,
      checkBrowserSession: auth.checkAuthSession,
      hasPasskey: auth.hasPasskey,
      rateLimited: auth.rateLimited,
      clientIp: (r) => clientIp(r, srv),
    });
    if (oauthResponse) return oauthResponse;

    if (path === "/mcp/communicator") return handleCommunicatorRequest(communicator, req, { requests: secretRequests }, { search: searchHandoffTranscript });
    if (path === "/mcp/connectors") return handleConnectorRequest(connectors, req);

    // One-time handoff upload links from handoff_session: the token in the path is the credential.
    if (path.startsWith(HANDOFF_UPLOAD_PATH)) return handleHandoffUpload(req, handoffRouteDeps);

    if (path === "/mcp") {
      if (!isMcpAuthed(req)) return mcpUnauthorized(auth.ORIGIN);
      // Stateless and JSON-only: no server-sent stream to open, no session to end.
      if (method !== "POST") return new Response("Method Not Allowed", { status: 405, headers: { allow: "POST" } });
      return handleMcpPost(mcpDeps, req);
    }

    // Outbound connector OAuth: the public client-metadata document and the inert callback
    // landing (no app cookie arrives on the provider's cross-site redirect; completion is a
    // same-origin POST under /api/connectors that requires the cookie and Origin).
    const connectorOAuthResponse = handleConnectorOAuthPublic(req, { oauth: connectorOAuth });
    if (connectorOAuthResponse) return connectorOAuthResponse;

    if (!path.startsWith("/api/")) {
      const res = serveStatic(path, req);
      return res ?? new Response("Not found", { status: 404 });
    }

    if (!allowsApiMutation(req, auth.ORIGIN, COOKIE_NAME)) {
      return json({ error: "Same-origin request required." }, 403);
    }

    /* ----- public auth endpoints ----- */

    if (path === "/api/me" && method === "GET") {
      return json({ authed: isAuthed(req), hasPasskey: auth.hasPasskey(), rpId: auth.RP_ID, mux: mux.newSessionBackend() });
    }

    if (path === "/api/auth/password" && method === "POST") {
      const ip = clientIp(req, srv);
      if (auth.rateLimited(`pw:${ip}`)) return json({ error: "Too many attempts. Try again in 15 minutes." }, 429);
      const body = await readJsonObject(req);
      if (typeof body.password !== "string" || !(await auth.verifyPassword(body.password))) {
        return json({ error: "Wrong password." }, 401);
      }
      auth.clearRateLimit(`pw:${ip}`);
      const token = auth.createAuthSession(req.headers.get("user-agent"));
      return json({ ok: true }, 200, { "set-cookie": authCookie(token, 30 * 24 * 3600) });
    }

    // One-time link from `coding-sessions setup-link`: signs this browser in once.
    if (path === "/api/auth/setup" && method === "POST") {
      if (auth.rateLimited(`setup:${clientIp(req, srv)}`)) return json({ error: "Too many attempts. Try again in 15 minutes." }, 429);
      const body = await readJsonObject(req);
      if (!consumeSetupToken({ get: getMeta, set: setMeta, delete: deleteMeta }, body.token)) {
        return json({ error: "This sign-in link is invalid, already used or expired. Run `sudo coding-sessions setup-link` on the server for a new one." }, 401);
      }
      const token = auth.createAuthSession(req.headers.get("user-agent"));
      return json({ ok: true }, 200, { "set-cookie": authCookie(token, 30 * 24 * 3600) });
    }

    if (path === "/api/auth/login/options" && method === "GET") {
      if (auth.rateLimited(`lo:${clientIp(req, srv)}`, 30)) return json({ error: "Too many attempts." }, 429);
      return json(await auth.authenticationOptions());
    }

    if (path === "/api/auth/login/verify" && method === "POST") {
      const ip = clientIp(req, srv);
      if (auth.rateLimited(`lv:${ip}`, 15)) return json({ error: "Too many attempts." }, 429);
      const body = await readJsonObject(req);
      const result = await auth.verifyAuthentication(String(body.challengeId ?? ""), body.response);
      if (!result.verified) return json({ error: result.error }, 401);
      auth.clearRateLimit(`lv:${ip}`);
      const token = auth.createAuthSession(req.headers.get("user-agent"));
      return json({ ok: true }, 200, { "set-cookie": authCookie(token, 30 * 24 * 3600) });
    }

    /* ----- browser sign-in for the cs CLI (device-code style) ----- */

    const cliLoginResponse = await handleCliLoginRoute(req, {
      origin: auth.ORIGIN, cookieName: COOKIE_NAME, checkBrowserSession: auth.checkAuthSession,
      logins: cliLogins, mintToken: auth.createCliToken,
      rateLimited: (key, max) => auth.rateLimited(key, max), clientIp: (r) => clientIp(r, srv),
    });
    if (cliLoginResponse) return cliLoginResponse;

    /* ----- machine-wide Codex auth: browser session only, never CLI bearer ----- */

    const codexAuthResponse = await handleCodexAuthRoute(req, {
      cookieName: COOKIE_NAME,
      checkBrowserSession: auth.checkAuthSession,
      isAuthenticated: isAuthed,
      controller: codexAuth,
    });
    if (codexAuthResponse) return codexAuthResponse;

    /* ----- machine-wide GitHub (gh) auth: browser session only, never CLI bearer ----- */

    const accountResponse = await handleAgentAccountsRoute(req, {
      cookieName: COOKIE_NAME, origin: auth.ORIGIN,
      checkBrowserSession: auth.checkAuthSession, accounts: accountsWithReconnect,
    });
    if (accountResponse) return accountResponse;

    /* ----- Secrets for sessions: browser session only, values never returned ----- */

    const secretsResponse = await handleSecretsRoute(req, {
      cookieName: COOKIE_NAME, origin: auth.ORIGIN, checkBrowserSession: auth.checkAuthSession,
      isAuthenticated: isAuthed, store: secretStore, onChanged: refreshSecretsFiles,
    });
    if (secretsResponse) return secretsResponse;

    const secretRequestsResponse = await handleSecretRequestsRoute(req, {
      cookieName: COOKIE_NAME, origin: auth.ORIGIN, checkBrowserSession: auth.checkAuthSession,
      isAuthenticated: isAuthed, requests: () => secretRequests, grants: stepUpGrants,
    });
    if (secretRequestsResponse) return secretRequestsResponse;

    const cliUpdatesResponse = await handleCliUpdatesRoute(req, {
      cookieName: COOKIE_NAME,
      origin: auth.ORIGIN,
      checkBrowserSession: auth.checkAuthSession,
      controller: cliUpdates,
    });
    if (cliUpdatesResponse) return cliUpdatesResponse;

    const appUpdatesResponse = await handleAppUpdatesRoute(req, {
      cookieName: COOKIE_NAME,
      origin: auth.ORIGIN,
      checkBrowserSession: auth.checkAuthSession,
      controller: appUpdates,
    });
    if (appUpdatesResponse) return appUpdatesResponse;

    const serverSettingsResponse = await handleServerSettingsRoute(req, {
      cookieName: COOKIE_NAME,
      origin: auth.ORIGIN,
      checkBrowserSession: auth.checkAuthSession,
      settings: serverSettings,
      grants: stepUpGrants,
      stepUp: {
        hasPasskey: auth.hasPasskey,
        options: () => auth.authenticationOptions("step-up"),
        verifyPasskey: async (challengeId, response) =>
          typeof challengeId === "string" && (await auth.verifyAuthentication(challengeId, response, "step-up")).verified,
        verifyPassword: auth.verifyPassword,
      },
      rateLimited: (key) => auth.rateLimited(key, 10),
    });
    if (serverSettingsResponse) return serverSettingsResponse;

    const connectorsResponse = await handleConnectorsRoute(req, {
      cookieName: COOKIE_NAME, checkBrowserSession: auth.checkAuthSession, isAuthenticated: isAuthed, connectors,
      oauth: connectorOAuth, origin: auth.ORIGIN, onOAuthConnected: (id) => secretRequests.oauthConnected(id),
    });
    if (connectorsResponse) return connectorsResponse;

    const githubAuthResponse = await handleGithubAuthRoute(req, {
      cookieName: COOKIE_NAME,
      checkBrowserSession: auth.checkAuthSession,
      isAuthenticated: isAuthed,
      controller: {
        status: githubStatusChecked,
        saveToken: saveGithubTokenChecked,
        logout: async () => { githubAccess.invalidate(); return removeGithubAuth(); },
        deviceStart: () => githubDeviceAuth.start(),
        deviceStatus: () => githubDeviceAuth.status(),
        deviceCancel: () => githubDeviceAuth.cancel(),
      },
    });
    if (githubAuthResponse) return githubAuthResponse;

    /* ----- everything below requires auth ----- */

    if (!isAuthed(req)) return json({ error: "Unauthorized" }, 401);

    const liveMatch = method === "GET" ? path.match(LIVE_ROUTE_RE) : null;
    if (liveMatch) {
      let id: string;
      try { id = decodeURIComponent(liveMatch[1]!); } catch { return json({ error: "No such session." }, 404); }
      const rawAfter = url.searchParams.get("after");
      const after = rawAfter !== null && /^\d{1,15}$/.test(rawAfter) ? Number(rawAfter) : null;
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return json(await liveHub.once(id, after));
      // A browser always sends Origin: refuse other sites riding the cookie. The CLI sends none.
      const origin = req.headers.get("origin");
      if (origin && origin !== auth.ORIGIN) return new Response("Forbidden", { status: 403 });
      if (liveHub.full()) return json({ error: "Too many live feeds open. Close one and retry." }, 429);
      return srv.upgrade(req, { data: { live: { id, after } } }) ? undefined : new Response("Upgrade failed", { status: 400 });
    }

    const acpResponse = await handleAcpRoute(req, {
      database: db, dataDir: config.dataDir,
      agents: () => listAcpAgents(mcpDeps.providers(), undefined, Bun.which("command-code")),
    });
    if (acpResponse) return acpResponse;

    if (path === "/api/capabilities" && method === "GET") {
      // Never the token itself — hasToken is all any client needs to render state.
      return json({
        ...APP_CAPABILITIES,
        defaults: { repository: serverSettings.get("defaultRepo") },
        agentPermissions: serverSettings.unrestricted() ? "unrestricted" : "standard",
        commandCode: { hasToken: hasCommandCodeToken() },
        commands: listCommands().map(({ id, slug, provider, label, envVar, hasToken, preset }) =>
          ({ id, slug, provider, label, envVar, hasToken, preset })),
      });
    }

    if (path === "/api/auth/logout" && method === "POST") {
      auth.destroyAuthSession(cookieValue(req, COOKIE_NAME));
      return json({ ok: true }, 200, { "set-cookie": authCookie("", 0) });
    }

    /* ----- Passkeys (managed from a web session only) -----
       A passkey is a way to sign in and to confirm protected changes, so a bearer token
       must not be able to add one for itself or remove the operator's. */

    if (path === "/api/auth/register/options" && method === "GET") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      return json(await auth.registrationOptions());
    }

    if (path === "/api/auth/register/verify" && method === "POST") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const body = await readJsonObject(req);
      const label = typeof body.label === "string" ? body.label.slice(0, 60) : null;
      const result = await auth.verifyRegistration(String(body.challengeId ?? ""), body.response, label);
      return result.verified ? json({ ok: true }) : json({ error: result.error }, 400);
    }

    if (path === "/api/passkeys" && method === "GET") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      return json({ passkeys: auth.credentialSummaries() });
    }

    if (path.startsWith("/api/passkeys/") && method === "DELETE") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      auth.deleteCredential(Number(path.split("/").pop()));
      return json({ ok: true });
    }

    /* ----- Commands registry (managed from a web session only) -----
       Registering a Command is arbitrary execution as the service user, so it takes
       the same posture as the credential routes: browser session, never a bearer
       token that lives in a config file on someone's laptop. */

    if (path === "/api/commands" && method === "GET") {
      if (!isAuthed(req)) return json({ error: "Unauthorized" }, 401);
      return json({ commands: listCommands() });
    }

    // Install agents on this server. A CLI token may do this too: it can already start
    // sessions that run anything as this account, so installing a known agent adds nothing.
    if (path === "/api/agent-installs" && method === "GET") {
      if (!isAuthed(req)) return json({ error: "Unauthorized" }, 401);
      const versions = await cliUpdates.versions(url.searchParams.get("fresh") === "1");
      return json({
        agents: INSTALLABLE_AGENTS.map(agent => ({ ...agent, version: versions[agent.id] ?? null })),
        job: agentInstaller.status(),
      });
    }

    if (path === "/api/agent-installs" && method === "POST") {
      if (!isAuthed(req)) return json({ error: "Unauthorized" }, 401);
      const body = await readJsonObject(req);
      const result = agentInstaller.start(body.agents);
      return result.ok ? json({ job: result.job }, 202) : json({ error: result.error }, result.status);
    }

    if (path === "/api/commands/presets" && method === "GET") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      return json({ presets: listPresets() });
    }

    if (path === "/api/commands" && method === "POST") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const body = await readJsonObject(req);
      const result = createCommand(body);
      return result.ok ? json({ command: result.command }) : json({ error: result.error }, 422);
    }

    // Per-Command credential. Browser session only — a CLI bearer token living in a
    // config file must not be able to write another service's credential. The stored
    // token is never returned by any route; listCommands reports only hasToken.
    if (path.startsWith("/api/commands/") && path.endsWith("/token") && method === "POST") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const id = Number(path.slice("/api/commands/".length, -"/token".length));
      if (!Number.isInteger(id)) return json({ error: "Bad id." }, 422);
      const body = await readJsonObject(req);
      const result = setCommandToken(id, body.token);
      return result.ok ? json({ ok: true }) : json({ error: result.error }, 422);
    }

    if (path.startsWith("/api/commands/") && path.endsWith("/token") && method === "DELETE") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const id = Number(path.slice("/api/commands/".length, -"/token".length));
      if (!Number.isInteger(id)) return json({ error: "Bad id." }, 422);
      return clearCommandToken(id) ? json({ ok: true }) : json({ error: "That command is already gone." }, 404);
    }

    if (path.startsWith("/api/commands/") && method === "DELETE") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const id = Number(path.split("/").pop());
      if (!Number.isInteger(id)) return json({ error: "Bad id." }, 422);
      return deleteCommand(id) ? json({ ok: true }) : json({ error: "That command is already gone." }, 404);
    }

    /* ----- CLI access tokens (managed from a web session only) ----- */

    if (path === "/api/cli-tokens" && method === "GET") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      return json({ tokens: auth.listCliTokens() });
    }

    if (path === "/api/cli-tokens" && method === "POST") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const body = await readJsonObject(req);
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 60) : null;
      return json({ token: auth.createCliToken(label) }); // raw value shown once
    }

    if (path.startsWith("/api/cli-tokens/") && method === "DELETE") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      auth.revokeCliToken(Number(path.split("/").pop()));
      return json({ ok: true });
    }

    /* ----- MCP connections (managed from a web session only) ----- */

    if (path === "/api/mcp-connections" && method === "GET") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      return json({ connections: oauth.listConnections(db) });
    }

    if (path.startsWith("/api/mcp-connections/") && method === "DELETE") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const clientId = decodePathPart(path.split("/").pop() ?? "");
      if (clientId === null) return json({ error: "Malformed path." }, 400);
      oauth.revokeClient(db, clientId);
      return json({ ok: true });
    }

    /* ----- Web terminals ----- */

    if (path === "/api/terminal" && method === "POST") {
      const body = await readJsonObject(req);
      const target = body.kind === "attach"
        ? { kind: "attach" as const, screen: String(body.screen ?? "") }
        : { kind: "shell" as const, cwd: body.cwd ? String(body.cwd) : undefined, login: typeof body.login === "string" ? body.login : undefined };
      const r = await terminal.open(target);
      return r.ok ? json({ ok: true, id: r.id, url: r.url, mux: r.mux }) : json({ error: r.error }, 422);
    }

    if (path === "/api/terminals" && method === "GET") {
      return json({ terminals: terminal.list() });
    }

    if (path.startsWith("/api/terminals/") && method === "DELETE") {
      const terminalId = decodePathPart(path.split("/").pop() ?? "");
      if (terminalId === null) return json({ error: "Malformed path." }, 400);
      await terminal.close(terminalId, url.searchParams.get("quit") === "1");
      return json({ ok: true });
    }

    /* ----- Synced Launch (cs CLI): status → prepare → [caller rsyncs] → launch ----- */

    if (path === "/api/synced/status" && method === "GET") {
      const r = await syncedStatus(String(url.searchParams.get("name") ?? ""));
      return r.ok ? json(r.status) : json({ error: r.error }, 422);
    }

    if (path === "/api/synced/handoff" && method === "GET") {
      const job = handoffJob(String(url.searchParams.get("name") ?? ""));
      return job ? json(job) : json({ error: "No handoff under that name.", code: "not_found" }, 404);
    }

    if (path === "/api/synced/prepare" && method === "POST") {
      const body = await readJsonObject(req);
      const r = await prepareSynced(String(body.name ?? ""), String(body.repo ?? ""), body.branch ? String(body.branch) : null);
      return r.ok ? json({ ok: true, workspacePath: r.workspacePath }) : json({ error: r.error }, 422);
    }

    if (path === "/api/synced/launch" && method === "POST") {
      const body = await readJsonObject(req);
      // cs handoff: the transcript was uploaded over SSH into the Workspace; adopt it first.
      if (body.handoff === true) {
        if (!body.resumeId) return json({ error: "A handoff needs resumeId.", code: "invalid_argument" }, 422);
        const mode = body.mode ?? "auto";
        if (!isHandoffMode(mode)) return json({ error: "mode must be auto, full, compact or lean.", code: "invalid_argument" }, 422);
        const adopted = adoptSyncedHandoff(String(body.name ?? ""), String(body.resumeId));
        if (!adopted.ok) return json({ error: adopted.error, code: adopted.code }, 422);
        const started = await startHandoff(String(body.name ?? ""), { resumeId: String(body.resumeId), prompt: body.prompt ? String(body.prompt) : null, autoMode: body.autoMode === true, mode });
        return started.ok ? json({ ok: true, ...started.job }) : json({ error: started.error }, 422);
      }
      const r = await launchSynced(String(body.name ?? ""), body.prompt ? String(body.prompt) : null, body.resumeId ? String(body.resumeId) : null, { autoMode: body.autoMode === true });
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 422);
    }

    if (path === "/api/sessions" && method === "GET") {
      // Which sessions wait on the member for a secret or a connector (names and ids only).
      const waiting = secretRequests.pendingByScreen();
      const sessions = withPrLinks(await listSessions()).map((s) => ({
        ...s, requests: s.id.startsWith("m:") ? waiting.get(s.id.slice(2)) ?? [] : [],
        finished: s.status !== "ended" && isFinished(sessionActivity(s), s.prs),
      }));
      return json({ sessions, archived: listArchive(), host: hostStats() });
    }

    const transcriptResponse = await handleTranscriptRoute(req, { database: db, roots: transcriptRoots, sendText: sessionIo.sendText });
    if (transcriptResponse) return transcriptResponse;

    if (path === "/api/archive/clear" && method === "POST") {
      return json(clearArchive());
    }

    if (path.startsWith("/api/archive/") && path.endsWith("/resume") && method === "POST") {
      const id = Number(path.slice("/api/archive/".length, -"/resume".length));
      if (!Number.isInteger(id)) return json({ error: "Bad id." }, 422);
      const body = await readJsonObject(req);
      const options = launchOptionsFromRequest(body);
      if (!options.ok) return json({ error: options.error }, 422);
      const r = await resumeArchived(id, options.provider);
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 422);
    }

    if (path.startsWith("/api/archive/") && method === "DELETE") {
      const id = Number(path.split("/").pop());
      if (!Number.isInteger(id)) return json({ error: "Bad id." }, 422);
      const result = await deleteArchived(id, url.searchParams.get("ws") === "1", url.searchParams.get("chat") === "1");
      return result.ok ? json(result) : json({ error: result.error }, 422);
    }

    // Agent sign-in drives a machine-wide login and shows its screen (which can hold
    // credentials), so like the Codex and GitHub sign-in routes it is never for a bearer token.
    if ((path.startsWith("/api/browser-auth/") || path.startsWith("/api/claude-auth/"))
      && !hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) {
      return json({ error: "Web session required." }, 403);
    }

    if (path === "/api/browser-auth/start" && method === "POST") {
      const started = await claudeChat.startBrowserAuth();
      return started.ok ? json(started) : json({ error: started.error }, 422);
    }

    if (path === "/api/browser-auth/status" && method === "GET") {
      return json({ ...claudeChat.browserAuthStatus(), queue: claudeChat.queueState() });
    }

    if (path === "/api/browser-auth/code" && method === "POST") {
      const body = await readJsonObject(req);
      const r = claudeChat.submitBrowserCode(String(body.code ?? "").trim());
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 422);
    }

    if (path === "/api/browser-auth/screen" && method === "GET") {
      const screen = claudeChat.browserScreen();
      if (!screen) return json({ error: "No live view." }, 404);
      return new Response(screen, { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
    }

    if (path === "/api/browser-auth/input" && method === "POST") {
      const r = claudeChat.sendBrowserInput(await req.json().catch(() => null));
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 422);
    }

    if (path === "/api/browser-auth/cancel" && method === "POST") {
      return json(await claudeChat.cancelBrowserAuth());
    }

    if (path === "/api/chat-queue/retry" && method === "POST") {
      const n = claudeChat.retryFailed();
      claudeChat.processQueue().catch(() => {});
      return json({ retried: n });
    }

    if (path === "/api/sessions" && method === "POST") {
      const body = await readJsonObject(req);
      const options = launchOptionsFromRequest(body);
      if (!options.ok) return json({ error: options.error }, 422);
      const unknown = unregisteredCommand(options.provider);
      if (unknown) return json({ error: unknown }, 422);
      const repo = typeof body.repo === "string" ? body.repo : "";
      const workspace = repo.trim();
      if (workspace && options.mode === "acp") return json({ error: ACP_WORKSPACE_ERROR }, 422);
      const result = workspace
        ? await launchWorkspaceSession(String(body.name ?? ""), repo, options.remoteControl, options.provider)
        : await launchSession(String(body.name ?? ""), Number(body.projectId), options.remoteControl, options.provider, options.mode);
      return result.ok ? json({ ok: true }) : json({ error: result.error }, 422);
    }

    if (path === "/api/sessions/end-finished" && method === "POST") {
      return json(await endFinished((await readJsonObject(req)).ids));
    }

    if (path === "/api/auto-cleanup" && method === "GET") {
      const last = cleanupDeps.lastRun();
      return json({ days: cleanupDeps.days(), lastRun: last });
    }

    if (path === "/api/auto-cleanup" && method === "PUT") {
      const r = cleanupDeps.setDays((await readJsonObject(req)).days);
      return r.ok ? json({ days: r.days, lastRun: cleanupDeps.lastRun() }) : json({ error: r.error }, 422);
    }

    if (path === "/api/sessions/kill-all" && method === "POST") {
      return json(await killAll());
    }

    if (path.startsWith("/api/sessions/") && path.endsWith("/ws-state") && method === "GET") {
      const id = decodePathPart(path.slice("/api/sessions/".length, -"/ws-state".length));
      if (id === null) return json({ error: "Malformed path." }, 400);
      return json(await workspaceState(id));
    }

    // Restart with new secrets: end and resume the same conversation (server/session-restart.ts).
    if (path.startsWith("/api/sessions/") && path.endsWith("/budget") && method === "PUT") {
      const id = decodePathPart(path.slice("/api/sessions/".length, -"/budget".length));
      if (id === null) return json({ error: "Malformed path." }, 400);
      if (!/^m:cs-[a-z0-9][a-z0-9_-]*$/.test(id)) return json({ error: "No such session." }, 404);
      const result = budgets.set(id.slice(2), (await readJsonObject(req)).tokens);
      return result.ok ? json(result) : json({ error: result.error }, result.status);
    }

    if (path.startsWith("/api/sessions/") && path.endsWith("/restart") && method === "POST") {
      const id = decodePathPart(path.slice("/api/sessions/".length, -"/restart".length));
      if (id === null) return json({ error: "Malformed path." }, 400);
      const result = await restart(id);
      return result.ok ? json(result) : json(result, result.ended ? 500 : 422);
    }

    if (path.startsWith("/api/sessions/") && method === "DELETE") {
      const id = decodePathPart(path.slice("/api/sessions/".length));
      if (id === null) return json({ error: "Malformed path." }, 400);
      const force = url.searchParams.get("force") === "1";
      const deleteWs = url.searchParams.get("ws") === "1";
      const deleteChat = url.searchParams.get("chat") === "1";
      const result = await killSession(id, force, deleteWs, deleteChat);
      return result.ok ? json({ ok: true }) : json({ error: result.error }, 422);
    }

    if (path === "/api/settings" && method === "GET") {
      return json({ prefix: sessionPrefix() });
    }

    if (path === "/api/settings" && method === "POST") {
      const body = await readJsonObject(req);
      const prefix = String(body.prefix ?? "").trim();
      if (prefix && !PREFIX_RE.test(prefix)) {
        return json({ error: "Prefix must be 1-12 chars: letters, numbers, dashes." }, 422);
      }
      rememberSessionPrefix(prefix); // records the outgoing prefix too
      setMeta("session_prefix", prefix);
      return json({ ok: true, prefix });
    }

    if (path === "/api/repos" && method === "GET") {
      return json({ repos: await listRepos() });
    }

    // Branches for one repo, so the launcher can offer a picker instead of asking
    // the operator to remember a branch name and type it after a `#`.
    if (path === "/api/repos/branches" && method === "GET") {
      const ref = parseRepoRef(url.searchParams.get("repo") ?? "");
      if (!ref) return json({ error: "That doesn't look like owner/repo." }, 422);
      const result = await fetchBranches(ref);
      return result.ok ? json({ repo: ref.slug, ...result.data }) : json({ error: result.error }, 422);
    }

    // A pasted pull-request URL resolves to the branch it wants to merge.
    if (path === "/api/repos/pull" && method === "GET") {
      const ref = parsePullRef(url.searchParams.get("url") ?? "");
      if (!ref) return json({ error: "That doesn't look like a pull request URL." }, 422);
      const result = await fetchPull(ref);
      return result.ok ? json(result.data) : json({ error: result.error }, 422);
    }

    if (path === "/api/claude-auth/start" && method === "POST") {
      const r = await claudeAuth.startAuth();
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 500);
    }

    if (path === "/api/claude-auth/status" && method === "GET") {
      return json(await claudeAuth.authStatus());
    }

    if (path === "/api/claude-auth/code" && method === "POST") {
      const body = await readJsonObject(req);
      const r = await claudeAuth.submitCode(String(body.code ?? "").trim());
      return r.ok ? json({ ok: true }) : json({ error: r.error }, 422);
    }

    if (path === "/api/claude-auth/cancel" && method === "POST") {
      return json(await claudeAuth.cancelAuth());
    }

    /* ----- Command Code credential: an API key the sessions inherit as an env var.
       Reported, never returned: the status route says whether a key is stored and
       whether the CLI accepts it, and no route hands the key back to a client. ----- */

    if (path === "/api/command-code-auth/status" && method === "GET") {
      const preflight = await preflightCommandCode();
      return json({
        hasToken: hasCommandCodeToken(),
        ok: preflight.ok,
        ...(preflight.ok
          ? { version: preflight.version }
          : { code: preflight.code, message: preflight.message }),
      });
    }

    // Browser session only, like every other credential write: a CLI bearer token
    // living in a config file must not be able to set another service's key.
    if (path === "/api/command-code-auth/token" && method === "POST") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      const body = await readJsonObject(req);
      const saved = setCommandCodeToken(body.token);
      if (!saved.ok) return json({ error: saved.error }, 422);
      // Report what the CLI makes of the key just stored, rather than "saved" alone.
      const preflight = await preflightCommandCode();
      if (preflight.ok) { recordAccountLogin("command-code", null); void accountReconnect.changed("command-code").catch(() => {}); }
      return json({
        ok: true,
        verified: preflight.ok,
        ...(preflight.ok ? { version: preflight.version } : { message: preflight.message }),
      });
    }

    if (path === "/api/command-code-auth/token" && method === "DELETE") {
      if (!hasBrowserSession(req, COOKIE_NAME, auth.checkAuthSession)) return json({ error: "Web session required." }, 403);
      return clearCommandCodeToken() ? json({ ok: true }) : json({ error: "No API key was stored." }, 404);
    }

    if (path === "/api/projects" && method === "GET") {
      return json({ projects: db.query("SELECT id, path, label FROM projects ORDER BY label").all() });
    }

    if (path === "/api/projects" && method === "POST") {
      const body = await readJsonObject(req);
      const checked = validateProjectPath(body.path, body.create === true);
      if (!checked.ok) return json({ error: checked.error }, 422);
      const p = checked.path;
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 60) : p;
      db.query("INSERT OR IGNORE INTO projects (path, label) VALUES (?, ?)").run(p, label);
      return json({ ok: true });
    }

    if (path.startsWith("/api/projects/") && method === "DELETE") {
      db.query("DELETE FROM projects WHERE id = ?").run(Number(path.split("/").pop()));
      return json({ ok: true });
    }

    return json({ error: "Not found" }, 404);
  },

  /* Relay each browser terminal socket to its per-terminal ttyd (raw byte proxy). */
  websocket: {
    open(ws) {
      const d = ws.data;
      if (d?.live) { liveHub.open(ws as unknown as Bun.ServerWebSocket<LiveSocketData>); return; }
      const info = d?.term;
      if (!info) { ws.close(); return; }
      terminal.markOpen(info.id);
      d.buf = [];
      const uws = new WebSocket(`ws+unix://${info.socketPath}:${info.path}`, info.proto ?? undefined);
      uws.binaryType = "arraybuffer";
      d.uws = uws;
      uws.onopen = () => { for (const m of d.buf ?? []) { try { uws.send(m); } catch {} } d.buf = null; };
      // Downstream: on screen bridges, strip mouse-mode enables so the browser
      // terminal never emits mouse reports (they leak into Claude's prompt as
      // junk through screen). zmx bridges pass the mouse through.
      const filter = { mouse: !!info.mouse };
      d.filter = filter;
      uws.onmessage = (e) => { try { ws.send(filterDownstream(e.data as any, filter) as any); } catch {} };
      uws.onclose = () => { try { ws.close(); } catch {} };
      uws.onerror = () => { try { ws.close(); } catch {} };
    },
    message(ws, message) {
      const d = ws.data;
      if (d?.live) return; // the live feed only pushes
      const uws = d?.uws as WebSocket | undefined;
      if (!uws) return;
      // Upstream: on screen bridges, drop mouse reports that still slip through.
      const m = filterUpstream(message as any, d.filter) as any;
      if (uws.readyState === WebSocket.OPEN) { try { uws.send(m); } catch {} }
      else if (d.buf) d.buf.push(m);
    },
    close(ws) {
      const d = ws.data;
      if (d?.live) { liveHub.close(ws as unknown as Bun.ServerWebSocket<LiveSocketData>); return; }
      if (d?.term?.id) { terminal.markClose(d.term.id); activitySignal.touch(); }
      try { d?.uws?.close(); } catch {}
    },
  },
});

if (config.activityPort !== null) {
  Bun.serve({ hostname: "127.0.0.1", port: config.activityPort, fetch: req => handleActivityRequest(req, activitySignal) });
  // Sample every minute too, so activity between two polls is not missed.
  setInterval(() => { void activitySignal.refresh(); }, 60_000).unref?.();
  console.log(`activity signal on http://127.0.0.1:${config.activityPort}/activity`);
}

// The MCP tools over a private Unix socket, for scripts and agents on this machine (docs/socket.md).
if (config.socketPath) {
  startControlSocket({ path: config.socketPath, deps: mcpDeps });
  console.log(`control socket at ${config.socketPath}`);
}

console.log(`coding-sessions listening on http://${config.listenHost.includes(":") ? `[${config.listenHost}]` : config.listenHost}:${server.port} (rpID: ${auth.RP_ID})`);

// GitHub access already working at startup: prepare the default repository as a project; never awaited.
if (config.prepareDefaultRepo && serverSettings.get("defaultRepo")) {
  void githubAccessReport().then((report) => defaultRepoProject.run(report)).catch(() => {});
}

// After the listener is up, so resumed agents can reach the communicator; never awaited.
if (config.resumeAfterBoot) {
  void runBootResume({ database: db, bootTime: readBootTime(), listSessions, resumeArchived, log: line => console.log(line) })
    .catch(error => console.error(`boot resume failed: ${(error as Error).message}`));
  // Record an agent that exits by itself soon after it does, so its archive row predates the
  // next boot and that boot leaves it ended, even when nobody has the app open.
  setInterval(() => { void listSessions().catch(() => {}); }, 60_000).unref();
}

// Secrets files: rebuilt for running sessions at start (the runtime directory may have been
// cleared), and swept every minute so a file never outlives its session for long.
refreshSecretsFiles();
setInterval(refreshSecretsFiles, 60_000).unref();

// Auto-cleanup (Settings, or the auto_cleanup MCP tool): hourly it notes which sessions are
// finished, and once a day ends those finished for the set number of days. Off by default.
const runAutoCleanup = () => autoCleanupTick({
  store: metaStore, now: Date.now, candidates: finishedCandidates,
  end: (id) => killSession(id), log: (line) => console.log(line),
}).catch((error) => console.error(`auto-cleanup failed: ${(error as Error).message}`));
setTimeout(runAutoCleanup, 5 * 60_000).unref();
setInterval(runAutoCleanup, 60 * 60_000).unref();

// Live agents survive service restarts; retain their credentials until their launch ends.
setInterval(() => {
  void communicator.prune().catch(() => console.error("Communicator retention cleanup failed."));
  void connectors.prune().catch(() => console.error("Connector retention cleanup failed."));
}, 6 * 60 * 60 * 1000).unref();
