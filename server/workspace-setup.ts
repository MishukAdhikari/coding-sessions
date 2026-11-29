import { closeSync, openSync, readSync, statSync } from "node:fs";
import { childEnvironment } from "./child-env";
import { redact } from "./live";

/**
 * A fresh workspace is prepared (cloned or copied) inside the session's own command, so a
 * failure there ends the session before its agent ever starts, with the output only in
 * `<workspace>.setup.log`. These helpers check a repository up front, and turn a failed
 * setup's log into a short reason the archive keeps.
 */

/** The last line a failed setup writes to its log; a log without it did not fail. */
export const SETUP_FAILED_MARK = "[coding-sessions] workspace setup failed";

const shellQuote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

/**
 * `mkdir -p <dir> && { <prep> ; } > <log> 2>&1`, and on failure the mark appended to the
 * log and the shell exits, so whatever the caller chains after it with `&&` never runs.
 */
export function setupStep(workspacesDir: string, prep: string, logPath: string): string {
  return `mkdir -p ${shellQuote(workspacesDir)} && { ${prep} ; } > ${shellQuote(logPath)} 2>&1 || ` +
    `{ printf '%s (exit %s)\\n' ${shellQuote(SETUP_FAILED_MARK)} "$?" >> ${shellQuote(logPath)} ; exit 1 ; }`;
}

/** Credentials out of git and shell output: user:pass@ in URLs, token shapes, Bearer values. */
export function redactSetupText(text: string): string {
  return redact(text, [])
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    .replace(/\b(Authorization:\s*)\S+(\s+\S+)?/gi, "$1[redacted]")
    .replace(/\b(token|password|passwd|secret)=\S+/gi, "$1=[redacted]");
}

const REASON_LINES = 5;
const REASON_MAX = 600;

/** The last lines before the failure mark, redacted; null when the log shows no failed setup. */
export function setupFailureReason(log: string): string | null {
  const lines = log
    .split(/[\r\n]+/)
    .map((line) => line.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim())
    .filter(Boolean);
  let mark = -1;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.startsWith(SETUP_FAILED_MARK)) { mark = i; break; }
  if (mark < 0) return null;
  const tail = lines.slice(Math.max(0, mark - REASON_LINES), mark);
  const text = redactSetupText(tail.join("\n")).trim();
  if (!text) return "Workspace setup failed before the agent started (no output).";
  return text.length > REASON_MAX ? "…" + text.slice(text.length - REASON_MAX + 1) : text;
}

const READ_TAIL_BYTES = 64 * 1024;

/**
 * Why a launch's setup failed, from its log: only a log written by this launch (modified
 * at or after it started, give or take a minute) counts, so an older failed launch under
 * the same name is never blamed.
 */
export function readSetupFailure(logPath: string, launchedAt: number): string | null {
  let fd: number | null = null;
  try {
    const st = statSync(logPath);
    if (!st.isFile() || st.mtimeMs < launchedAt - 60_000) return null;
    const size = Math.min(st.size, READ_TAIL_BYTES);
    const buf = Buffer.alloc(size);
    fd = openSync(logPath, "r");
    readSync(fd, buf, 0, size, st.size - size);
    return setupFailureReason(buf.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch {}
  }
}

/* ---------- can the app read the repository? ---------- */

export interface RepoProbeResult { code: number; err: string; timedOut?: boolean }
export type RepoProbe = (url: string) => Promise<RepoProbeResult>;

const PROBE_TIMEOUT_MS = 20_000;

/**
 * `git ls-remote --exit-code <url> HEAD` with the environment the clone gets: the app's own
 * git and GitHub credentials, never a terminal prompt.
 */
export const probeRepoAccess: RepoProbe = async (url) => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["git", "ls-remote", "--exit-code", url, "HEAD"], {
      stdin: "ignore", stdout: "ignore", stderr: "pipe",
      env: childEnvironment({ GIT_TERMINAL_PROMPT: "0" }),
    });
  } catch {
    return { code: 0, err: "" }; // no git to ask: the launch reports what the clone says
  }
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, PROBE_TIMEOUT_MS);
  try {
    const err = await new Response(proc.stderr as ReadableStream).text();
    const code = await proc.exited;
    return { code, err, ...(timedOut ? { timedOut } : {}) };
  } finally {
    clearTimeout(timer);
  }
};

const ACCESS_DENIED = /repository not found|not found|could not read (username|password)|authentication failed|terminal prompts disabled|permission denied|access denied|\b40[134]\b|invalid username or password/i;

/**
 * Null when the repository can be read (or the check could not tell: it timed out), else
 * the message a launch answers with. `ls-remote --exit-code` exits 2 for an empty
 * repository, which clones fine.
 */
export function repoAccessError(slug: string, result: RepoProbeResult): string | null {
  if (result.timedOut || result.code === 0 || result.code === 2) return null;
  const lines = result.err.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  const last = redactSetupText(lines[lines.length - 1] ?? "").slice(0, 240);
  if (ACCESS_DENIED.test(result.err)) {
    return `Can't read ${slug} with this server's GitHub access: the repository is private or not included in the app's GitHub access, or it does not exist. ` +
      `Fix: open GitHub access (gh) in the app's menu and include ${slug} (or sign in to GitHub there), then launch again.`;
  }
  return `Can't read ${slug}: git could not reach it${last ? ` (${last})` : ""}. Check the repository name and the server's network, then launch again.`;
}

/** Run the probe for a repository; null when it can be read. */
export async function checkRepoAccess(slug: string, url: string, probe: RepoProbe = probeRepoAccess): Promise<string | null> {
  try { return repoAccessError(slug, await probe(url)); } catch { return null; }
}
