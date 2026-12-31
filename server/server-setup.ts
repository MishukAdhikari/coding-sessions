/**
 * Server setup from an operator's agent: what a fresh server still needs, the non-root
 * checks and repairs the service account can make itself, and Claude Code's first-run
 * onboarding. Used by the MCP tools server_status, doctor and setup_agents, so a local
 * agent can take a new server to working without SSH.
 *
 * Nothing here runs as root, reads a secret's value, or returns a sign-in link: sign-in
 * stays with agent_auth, secrets with request_secret, root repairs with the human
 * (the exact `sudo coding-sessions …` command is returned instead).
 */
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/* ---------- Claude Code's first-run onboarding ---------- */

/** ~/.claude.json, Claude Code's own state file for this account. */
export const claudeStateFile = (home = homedir()) => join(home, ".claude.json");

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/** Whether Claude Code's theme picker and security notes were already passed for this account. */
export function claudeOnboardingDone(home = homedir()): boolean {
  return readJson(claudeStateFile(home))?.hasCompletedOnboarding === true;
}

/**
 * Pass Claude Code's first-run onboarding for this account (theme picker, security
 * notes) without a terminal: the same flags Claude Code writes when a person finishes
 * it. Folder trust is not touched here; that is the trust_workspaces setting.
 * Keeps every other key; refuses to replace a file it cannot parse.
 */
export function completeClaudeOnboarding(home = homedir(), version: string | null = null): { ok: true; changed: boolean } | { ok: false; error: string } {
  const file = claudeStateFile(home);
  let state: Record<string, unknown> = {};
  if (existsSync(file)) {
    const parsed = readJson(file);
    if (!parsed) return { ok: false, error: `${file} is not valid JSON; Claude Code would not read it either. Move it aside and start Claude Code once.` };
    if (lstatSync(file).isSymbolicLink()) return { ok: false, error: `${file} is a symlink; refusing to write through it.` };
    state = parsed;
  }
  if (state.hasCompletedOnboarding === true && typeof state.theme === "string") return { ok: true, changed: false };
  state.hasCompletedOnboarding = true;
  if (typeof state.theme !== "string") state.theme = "dark";
  if (version && typeof state.lastOnboardingVersion !== "string") state.lastOnboardingVersion = version;
  const tmp = `${file}.cs-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
  return { ok: true, changed: true };
}

/**
 * Mark an API key as approved the way Claude Code records the "use this API key?" answer
 * (the key's last 20 characters in customApiKeyResponses.approved). Called only for the
 * ANTHROPIC_API_KEY the operator stored in Coding Sessions. Without it, a Claude Code that
 * is not signed in and whose onboarding was completed above silently rejects the key ("Not
 * logged in"). When Claude Code is signed in to claude.ai, the key is left for the session's
 * own programs (tests, scripts) and never approved for Claude Code itself: approving it would
 * move every running Claude session onto the key. A key the operator turned off stays off.
 * Only the suffix Claude Code itself stores is written; nothing is returned.
 */
/** True when Claude Code holds a claude.ai sign-in (it records the account in .claude.json). */
export function claudeSignedIn(state: Record<string, unknown> | null): boolean {
  const account = state?.oauthAccount;
  return !!account && typeof account === "object" && typeof (account as { accountUuid?: unknown }).accountUuid === "string";
}

export type ClaudeBilling = { source: "claude.ai" | "api_key" | "none"; key?: string };

/**
 * What a Claude session bills to, read the way Claude Code decides it: an approved stored key
 * wins over the claude.ai sign-in; without either nothing works. key is the stored key's last
 * four characters, never more. keyStored: an ANTHROPIC_API_KEY is stored for the sessions.
 */
export function claudeBilling(keyStored: boolean, home = homedir()): ClaudeBilling {
  const state = readJson(claudeStateFile(home));
  const responses = (state?.customApiKeyResponses && typeof state.customApiKeyResponses === "object" ? state.customApiKeyResponses : {}) as { approved?: unknown; rejected?: unknown };
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const rejected = list(responses.rejected);
  const approved = list(responses.approved).find((suffix) => !rejected.includes(suffix));
  if (keyStored && approved) return { source: "api_key", key: approved.slice(-4) };
  if (claudeSignedIn(state)) return { source: "claude.ai" };
  return keyStored ? { source: "api_key" } : { source: "none" };
}

export function approveClaudeApiKey(key: string, home = homedir()): boolean {
  const suffix = key.trim().slice(-20);
  if (suffix.length < 20) return false;
  const file = claudeStateFile(home);
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) return false;
  const state = existsSync(file) ? readJson(file) : {};
  if (!state) return false;
  if (claudeSignedIn(state)) return false;
  const responses = (state.customApiKeyResponses && typeof state.customApiKeyResponses === "object" ? state.customApiKeyResponses : {}) as { approved?: unknown; rejected?: unknown };
  const approved = Array.isArray(responses.approved) ? responses.approved.filter((v): v is string => typeof v === "string") : [];
  const rejected = Array.isArray(responses.rejected) ? responses.rejected.filter((v): v is string => typeof v === "string") : [];
  if (approved.includes(suffix) || rejected.includes(suffix)) return false;
  state.customApiKeyResponses = { ...responses, approved: [...approved, suffix], rejected };
  const tmp = `${file}.cs-${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}

/* ---------- doctor: non-root checks and repairs ---------- */

export type FindingStatus = "ok" | "warn" | "fail";

export interface Finding {
  check: string;
  status: FindingStatus;
  detail: string;
  /** What fixes it: an MCP call, or the exact root command for a human. */
  fix?: string;
  /** Only a person can do it (root on the server, a sign-in, a secret value). */
  human?: boolean;
  /** doctor {fix: true} repaired it. */
  repaired?: boolean;
}

export interface DoctorDeps {
  home: string;
  uid: number;
  which(name: string): string | null;
  host(): { diskFreeGb: number; memTotalGb: number } | null;
  /** Playwright's Chromium for the Claude.ai browser sign-in. */
  browserInstalled(): boolean;
  claudeInstalled(): boolean;
  claudeVersion(): string | null;
  /** The claude.ai browser that deletes chats: its last sign-in and the deletion queue. */
  chatBrowser?(): ChatBrowserState;
}

export interface ChatBrowserState {
  running: boolean;     // a sign-in is in progress
  state: string;        // the last sign-in's outcome: idle, success, error, blocked, …
  email: string;        // the account it signs in as; empty when the feature is not set up
  authed: boolean;      // a signed-in profile exists
  authExpired: boolean; // deletions found the login expired
  pending: number;
  failed: number;
}

/** The doctor's word on the claude.ai browser, or null when nobody uses it. Pure. */
export function chatBrowserFinding(cb: ChatBrowserState): Finding | null {
  if (!cb.email && !cb.authed && !cb.pending && !cb.failed) return null;
  const check = "Claude.ai browser sign-in";
  const queued = cb.pending + cb.failed;
  const waiting = queued ? ` ${queued} chat deletion${queued === 1 ? " is" : "s are"} waiting.` : "";
  const settings = "Settings → Claude.ai browser";
  if (cb.running) return { check, status: "ok", detail: "A sign-in is in progress." };
  if (cb.state === "blocked") {
    return { check, status: "warn", human: true,
      detail: `claude.ai refused this server's browser (“Couldn't verify your browser”), so chats can't be deleted from here.${waiting}`,
      fix: `Delete chats in Claude yourself; try signing in again later (${settings}).` };
  }
  if (cb.authExpired || !cb.authed) {
    return { check, status: "warn", human: true, detail: `${cb.authExpired ? "The claude.ai login expired" : "Not signed in to claude.ai"}.${waiting}`, fix: `${settings} → Sign in; failed deletions then retry.` };
  }
  if (cb.failed) return { check, status: "warn", human: true, detail: `${cb.failed} chat deletion${cb.failed === 1 ? "" : "s"} failed.`, fix: `${settings} → Sign in again; failed deletions then retry.` };
  return { check, status: "ok", detail: `Signed in${cb.email ? ` as ${cb.email}` : ""}; chat deletions work.${cb.pending ? ` ${cb.pending} queued.` : ""}` };
}

export const ROOT_DOCTOR = "sudo coding-sessions doctor --fix";

/** Files under `dir` (bounded walk) that this account does not own: only root can give them back. */
function foreignFiles(dir: string, uid: number, limit = 4000): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (path: string, depth: number) => {
    if (out.length >= 5 || seen >= limit) return;
    let st;
    try { st = lstatSync(path); } catch { return; }
    seen++;
    if (st.uid !== uid) { out.push(path); return; }
    if (!st.isDirectory() || st.isSymbolicLink() || depth > 4) return;
    let names: string[] = [];
    try { names = readdirSync(path); } catch { return; }
    for (const name of names) {
      if (name === "node_modules" && depth > 1) continue;
      walk(join(path, name), depth + 1);
    }
  };
  if (existsSync(dir)) walk(dir, 0);
  return out;
}

/** The checks the service account can run on itself; with `fix`, the repairs it can make. */
export function runDoctor(deps: DoctorDeps, fix: boolean): Finding[] {
  const findings: Finding[] = [];
  const add = (f: Finding) => findings.push(f);

  // Ownership: npm, the Claude installer and the agents write here as this account.
  for (const rel of [".local", ".claude", ".codex", ".claude.json", "workspaces"]) {
    const foreign = foreignFiles(join(deps.home, rel), deps.uid);
    if (foreign.length) add({ check: `owner of ~/${rel}`, status: "fail", detail: `Not owned by the service account: ${foreign.join(", ")}. Installs and agents fail with EACCES.`, fix: ROOT_DOCTOR, human: true });
  }
  if (!findings.length) add({ check: "file owners in the service home", status: "ok", detail: "~/.local, ~/.claude, ~/.codex and ~/workspaces belong to the service account." });

  // ~/.claude.json holds Claude Code's state and per-folder trust: private to the account.
  const state = claudeStateFile(deps.home);
  if (existsSync(state)) {
    const st = lstatSync(state);
    if (st.uid === deps.uid && !st.isSymbolicLink() && (st.mode & 0o077)) {
      if (fix) { try { chmodSync(state, 0o600); add({ check: "~/.claude.json mode", status: "ok", detail: "Made private (0600).", repaired: true }); } catch { add({ check: "~/.claude.json mode", status: "fail", detail: "Could not make it private.", fix: ROOT_DOCTOR, human: true }); } }
      else add({ check: "~/.claude.json mode", status: "warn", detail: `Readable by others (${(st.mode & 0o777).toString(8)}).`, fix: "doctor {fix: true}" });
    }
  }

  // Claude Code's first-run screens block every first session in a terminal.
  if (deps.claudeInstalled()) {
    if (claudeOnboardingDone(deps.home)) add({ check: "Claude Code onboarding", status: "ok", detail: "Theme and security notes are done; new sessions start at the prompt." });
    else if (fix) {
      const r = completeClaudeOnboarding(deps.home, deps.claudeVersion());
      add(r.ok ? { check: "Claude Code onboarding", status: "ok", detail: "Completed the first-run onboarding (theme, security notes) for the service account.", repaired: true }
        : { check: "Claude Code onboarding", status: "fail", detail: r.error });
    } else add({ check: "Claude Code onboarding", status: "warn", detail: "Not done: the first terminal session stops at the theme picker and security notes.", fix: "doctor {fix: true}" });
  }

  // Root-only system pieces the installer puts in place.
  for (const [bin, what] of [["screen", "screen (sessions run in it)"], ["ttyd", "ttyd (the web terminal)"], ["git", "git"]] as const) {
    if (!deps.which(bin)) add({ check: what, status: "fail", detail: `${bin} is not installed.`, fix: "sudo coding-sessions setup", human: true });
  }

  const host = deps.host();
  if (host) {
    add(host.diskFreeGb >= 5 ? { check: "free disk", status: "ok", detail: `${host.diskFreeGb} GB free.` }
      : { check: "free disk", status: "fail", detail: `${host.diskFreeGb} GB free; new sessions are refused under 5 GB.`, fix: "Free some space on the server.", human: true });
    if (host.memTotalGb < 2) add({ check: "memory", status: "warn", detail: `${host.memTotalGb} GB RAM; agents need about 2 GB.`, fix: "sudo coding-sessions setup --swap", human: true });
  }

  if (!deps.browserInstalled()) add({ check: "Claude.ai browser", status: "warn", detail: "Playwright Chromium is not installed (only needed for the Claude.ai browser sign-in).", fix: "sudo coding-sessions browser install", human: true });
  else {
    const cb = deps.chatBrowser?.();
    const finding = cb ? chatBrowserFinding(cb) : null;
    if (finding) add(finding);
  }
  return findings;
}

/** Playwright keeps its browsers under ~/.cache/ms-playwright/chromium-*. */
export function playwrightChromium(home = homedir()): boolean {
  try { return readdirSync(join(home, ".cache", "ms-playwright")).some((n) => n.startsWith("chromium")); } catch { return false; }
}
