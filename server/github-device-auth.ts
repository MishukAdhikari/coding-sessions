import { childEnvironment } from "./child-env";
import { ghBinary } from "./github-auth";

/**
 * GitHub device sign-in, the `gh auth login --web` flow without a terminal: gh prints a
 * one-time code and github.com/login/device, then waits while the user approves on any
 * device. The code and link are shown in the app; the resulting login lives only in gh's
 * own store, like the pasted-token path. One attempt at a time, killed after 15 minutes
 * (GitHub's own device-code lifetime). The code is shown to the signed-in browser only —
 * it is never logged.
 */

export type GithubDeviceState = "idle" | "starting" | "awaiting" | "success" | "failed" | "expired" | "cancelled";

export interface GithubDeviceStatus {
  state: GithubDeviceState;
  userCode?: string;
  verificationUrl?: string;
  account?: string | null;
  error?: string;
}

export interface GithubDeviceProcess {
  stdout: ReadableStream<Uint8Array> | null;
  stderr: ReadableStream<Uint8Array> | null;
  exited: Promise<number>;
  /** Stops gh and anything it started (the whole process group). */
  kill(): void;
}

export interface GithubDeviceRunner {
  which(): string | null;
  spawn(argv: readonly string[]): GithubDeviceProcess;
}

export interface GithubDeviceController {
  start(): Promise<GithubDeviceStatus>;
  status(): GithubDeviceStatus;
  cancel(): Promise<GithubDeviceStatus>;
}

export interface GithubDeviceOptions {
  runner?: GithubDeviceRunner;
  /** After gh exits 0: wire git's credential helper (best-effort). */
  setupGit?: () => Promise<unknown>;
  readAccount?: () => Promise<string | null>;
  /** After the login is stored: refresh the access check and the like. */
  onAuthenticated?: () => void | Promise<void>;
  timeoutMs?: number;
  handshakeTimeoutMs?: number;
  setTimer?: (callback: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1_024;
/** The only link ever handed to the browser, whatever gh prints. */
export const GITHUB_DEVICE_URL = "https://github.com/login/device";
const NOT_INSTALLED = "The GitHub CLI (gh) is not installed on the server. Install it (apt install gh) and try again.";

export const GITHUB_DEVICE_ARGV = (bin: string): string[] =>
  [bin, "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--scopes", "workflow"];

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "");

/**
 * Read the code and link out of everything gh printed so far. Parsed from the whole text each
 * time so a value cut at a chunk boundary is completed by the next chunk; the link must equal
 * the GitHub device page exactly.
 */
export function parseDeviceOutput(output: string): { userCode: string | null; verificationUrl: string | null } {
  const text = stripAnsi(output);
  const userCode = text.match(/one-time code:\s*([A-Z0-9]{4}-[A-Z0-9]{4})(?![A-Z0-9-])/)?.[1] ?? null;
  let verificationUrl: string | null = null;
  for (const match of text.matchAll(/https:\/\/[^\s<>"']+(?=\s)/g)) {
    // Only a link followed by whitespace is complete; a cut-off one waits for the rest.
    if (match[0].replace(/[),.;!?]+$/, "") === GITHUB_DEVICE_URL) { verificationUrl = GITHUB_DEVICE_URL; break; }
  }
  return { userCode, verificationUrl };
}

/** One short line of gh's last words: no links, codes or tokens, no control characters. */
export function sanitizeDeviceError(text: string): string {
  const safe = stripAnsi(text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/https?:\/\/[^\s<>"']+/gi, "[link]")
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4}\b/g, "[code]")
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{22,})\b/g, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[redacted]");
  const last = safe.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1) ?? "";
  return last.slice(0, 200);
}

export const bunGithubDeviceRunner: GithubDeviceRunner = {
  which: ghBinary,
  spawn(argv) {
    const child = Bun.spawn([...argv], {
      // A stale GH_TOKEN would make gh refuse to store a new login; BROWSER=false keeps it from
      // trying xdg-open on a headless server.
      env: childEnvironment({ GH_TOKEN: "", GITHUB_TOKEN: "", BROWSER: "false", GH_PROMPT_DISABLED: "1" }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true, // own process group, so cancel stops gh's children too
    });
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      exited: child.exited,
      kill() {
        if (child.exitCode !== null) return;
        try { process.kill(-child.pid, "SIGTERM"); } catch { try { child.kill(); } catch {} }
        const force = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 2_000);
        void child.exited.then(() => clearTimeout(force));
      },
    };
  },
};

export function createGithubDeviceAuth(options: GithubDeviceOptions = {}): GithubDeviceController {
  const runner = options.runner ?? bunGithubDeviceRunner;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const setTimer = options.setTimer ?? ((cb: () => void, ms: number) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let current: GithubDeviceStatus = { state: "idle" };
  let active: { id: number; process: GithubDeviceProcess; timer: unknown; handshake: unknown; output: string; bytes: number } | null = null;
  let counter = 0;

  const snapshot = (): GithubDeviceStatus => ({ ...current });

  function stop(attempt: NonNullable<typeof active>): void {
    clearTimer(attempt.timer);
    clearTimer(attempt.handshake);
    try { attempt.process.kill(); } catch {}
  }

  function end(attempt: NonNullable<typeof active>, status: GithubDeviceStatus, kill = true): void {
    if (active?.id !== attempt.id) return;
    active = null;
    if (kill) stop(attempt); else { clearTimer(attempt.timer); clearTimer(attempt.handshake); }
    current = status;
  }

  async function consume(attempt: NonNullable<typeof active>, stream: ReadableStream<Uint8Array> | null): Promise<void> {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (active?.id !== attempt.id || attempt.bytes >= MAX_OUTPUT_BYTES) continue;
      attempt.output += decoder.decode(value.subarray(0, MAX_OUTPUT_BYTES - attempt.bytes), { stream: true });
      attempt.bytes += value.byteLength;
      const { userCode, verificationUrl } = parseDeviceOutput(attempt.output);
      if (userCode && verificationUrl && current.state === "starting") {
        clearTimer(attempt.handshake);
        current = { state: "awaiting", userCode, verificationUrl };
      }
    }
  }

  async function finish(attempt: NonNullable<typeof active>, code: number): Promise<void> {
    if (active?.id !== attempt.id) return; // cancelled or expired while gh was exiting
    if (code !== 0) {
      const detail = sanitizeDeviceError(attempt.output);
      end(attempt, { state: "failed", error: detail ? `GitHub sign-in did not finish: ${detail}` : "GitHub sign-in did not finish." }, false);
      return;
    }
    try { await options.setupGit?.(); } catch {} // best-effort, as the token path
    let account: string | null = null;
    try { account = (await options.readAccount?.()) ?? null; } catch {}
    try { await options.onAuthenticated?.(); } catch {}
    end(attempt, { state: "success", account }, false);
  }

  return {
    async start() {
      if (active) return snapshot();
      const bin = runner.which();
      if (!bin) { current = { state: "failed", error: NOT_INSTALLED }; return snapshot(); }
      let process: GithubDeviceProcess;
      try { process = runner.spawn(GITHUB_DEVICE_ARGV(bin)); }
      catch (error) {
        current = { state: "failed", error: sanitizeDeviceError(error instanceof Error ? error.message : "") || "Could not start gh." };
        return snapshot();
      }
      const attempt = { id: ++counter, process, timer: null as unknown, handshake: null as unknown, output: "", bytes: 0 };
      active = attempt;
      current = { state: "starting" };
      attempt.timer = setTimer(() => {
        end(attempt, { state: "expired", error: "The sign-in code expired. Start again to get a new one." });
      }, timeoutMs);
      attempt.handshake = setTimer(() => {
        end(attempt, { state: "failed", error: "GitHub did not provide a sign-in code. Start again, or use a token instead." });
      }, handshakeTimeoutMs);
      const out = consume(attempt, process.stdout);
      const err = consume(attempt, process.stderr);
      void (async () => {
        const code = await process.exited;
        await Promise.allSettled([out, err]);
        await finish(attempt, code);
      })();
      return snapshot();
    },
    status: snapshot,
    async cancel() {
      if (active) end(active, { state: "cancelled" });
      return snapshot();
    },
  };
}
