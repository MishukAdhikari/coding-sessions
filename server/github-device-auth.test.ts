import { expect, test } from "bun:test";
import { createGithubDeviceAuth, parseDeviceOutput, sanitizeDeviceError, type GithubDeviceProcess } from "./github-device-auth";

const OUT = "! First copy your one-time code: ABCD-1234\nOpen this URL to continue in your web browser: https://github.com/login/device\n";

test("parser reads the code and the exact GitHub link, ignoring colour codes", () => {
  expect(parseDeviceOutput(OUT)).toEqual({ userCode: "ABCD-1234", verificationUrl: "https://github.com/login/device" });
  expect(parseDeviceOutput("! First copy your one-time code: \x1b[1mWXYZ-9876\x1b[0m\nhttps://github.com/login/device\n"))
    .toEqual({ userCode: "WXYZ-9876", verificationUrl: "https://github.com/login/device" });
});

test("parser rejects other links and malformed codes", () => {
  for (const url of ["https://evil.example/login/device", "https://github.com.evil.example/login/device",
    "https://github.com/login/device/../x", "http://github.com/login/device", "https://github.com/login/device?next=1"]) {
    expect(parseDeviceOutput(`one-time code: ABCD-1234\n${url}\n`).verificationUrl).toBeNull();
  }
  expect(parseDeviceOutput("one-time code: ABCD-12345\n").userCode).toBeNull();
  expect(parseDeviceOutput("one-time code: abcd-1234\n").userCode).toBeNull();
});

test("parser waits for a value cut at a chunk edge", () => {
  for (let cut = 1; cut < OUT.length; cut++) {
    const early = parseDeviceOutput(OUT.slice(0, cut));
    if (early.userCode) expect(early.userCode).toBe("ABCD-1234"); // never a truncated code
    if (early.verificationUrl) expect(early.verificationUrl).toBe("https://github.com/login/device");
  }
  expect(parseDeviceOutput(OUT.slice(0, 40)).userCode).toBeNull();
  expect(parseDeviceOutput(OUT.slice(0, OUT.length - 8)).verificationUrl).toBeNull();
  expect(parseDeviceOutput(OUT)).toEqual({ userCode: "ABCD-1234", verificationUrl: "https://github.com/login/device" });
});

test("error text is one short line without links, codes or tokens", () => {
  const raw = "line one\nfailed at https://github.com/login/device with ABCD-1234 ghp_" + "a".repeat(30) + "\n";
  const safe = sanitizeDeviceError(raw);
  expect(safe).not.toContain("\n");
  expect(safe).not.toContain("ABCD-1234");
  expect(safe).not.toContain("ghp_");
  expect(safe).not.toContain("https://");
});

function fake() {
  const enc = new TextEncoder();
  const controllers: Record<"stdout" | "stderr", ReadableStreamDefaultController<Uint8Array> | null> = { stdout: null, stderr: null };
  const mk = (k: "stdout" | "stderr") => new ReadableStream<Uint8Array>({ start(c) { controllers[k] = c; } });
  let exit!: (code: number) => void;
  const exited = new Promise<number>((r) => { exit = r; });
  const proc: GithubDeviceProcess & { killed: number } = { stdout: mk("stdout"), stderr: mk("stderr"), exited, killed: 0, kill() { proc.killed++; } };
  return {
    proc,
    emit: (text: string, to: "stdout" | "stderr" = "stderr") => controllers[to]!.enqueue(enc.encode(text)),
    exit: (code: number) => { controllers.stdout!.close(); controllers.stderr!.close(); exit(code); },
  };
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

function setup(extra: Parameters<typeof createGithubDeviceAuth>[0] = {}) {
  const f = fake();
  const log: string[] = [];
  const spawned: string[][] = [];
  const timers: Array<{ cb: () => void; ms: number; live: boolean }> = [];
  const auth = createGithubDeviceAuth({
    runner: { which: () => "/usr/bin/gh", spawn: (argv) => { spawned.push([...argv]); return f.proc; } },
    setupGit: async () => { log.push("setup-git"); },
    readAccount: async () => "octocat",
    onAuthenticated: () => { log.push("authenticated"); },
    setTimer: (cb, ms) => { timers.push({ cb, ms, live: true }); return timers.length - 1; },
    clearTimer: (h) => { const t = timers[h as number]; if (t) t.live = false; },
    ...extra,
  });
  return { f, auth, log, spawned, timers };
}

test("start spawns gh --web with the workflow scope, shows the code, then succeeds after setup-git", async () => {
  const { f, auth, log, spawned } = setup();
  expect((await auth.start()).state).toBe("starting");
  expect(spawned[0]).toEqual(["/usr/bin/gh", "auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--web", "--scopes", "workflow"]);
  f.emit("! First copy your one-time code: ABCD-12");
  await settle();
  expect(auth.status().state).toBe("starting");
  f.emit("34\nOpen this URL to continue in your web browser: https://github.com/login/device\n");
  await settle();
  expect(auth.status()).toEqual({ state: "awaiting", userCode: "ABCD-1234", verificationUrl: "https://github.com/login/device" });
  f.exit(0);
  await settle();
  expect(auth.status()).toEqual({ state: "success", account: "octocat" });
  expect(log).toEqual(["setup-git", "authenticated"]);
  expect(f.proc.killed).toBe(0);
});

test("only one login runs at a time", async () => {
  const { auth, spawned } = setup();
  await auth.start();
  await auth.start();
  expect(spawned).toHaveLength(1);
});

test("a non-zero exit fails with one short line and never runs setup-git", async () => {
  const { f, auth, log } = setup();
  await auth.start();
  f.emit(OUT + "error: authorization timed out ABCD-1234\n");
  await settle();
  f.exit(1);
  await settle();
  const s = auth.status();
  expect(s.state).toBe("failed");
  expect(s.error).toContain("authorization timed out");
  expect(s.error).not.toContain("ABCD-1234");
  expect(s.error).not.toContain("\n");
  expect(log).toEqual([]);
});

test("cancel kills the process and a late exit cannot turn it into success", async () => {
  const { f, auth, log } = setup();
  await auth.start();
  f.emit(OUT);
  await settle();
  expect((await auth.cancel()).state).toBe("cancelled");
  expect(f.proc.killed).toBe(1);
  f.exit(0);
  await settle();
  expect(auth.status().state).toBe("cancelled");
  expect(log).toEqual([]);
});

test("the 15 minute deadline expires the login and kills gh", async () => {
  const { f, auth, timers } = setup();
  await auth.start();
  f.emit(OUT);
  await settle();
  const deadline = timers.find((t) => t.ms === 15 * 60_000)!;
  deadline.cb();
  expect(auth.status().state).toBe("expired");
  expect(f.proc.killed).toBe(1);
});

test("no code within the handshake window fails instead of waiting forever", async () => {
  const { f, auth, timers } = setup();
  await auth.start();
  timers.find((t) => t.ms === 30_000)!.cb();
  expect(auth.status().state).toBe("failed");
  expect(f.proc.killed).toBe(1);
});

test("a missing gh fails at once; a new start works after a finished attempt", async () => {
  const none = createGithubDeviceAuth({ runner: { which: () => null, spawn: () => { throw new Error("no"); } } });
  const s = await none.start();
  expect(s.state).toBe("failed");
  expect(s.error).toContain("gh) is not installed");

  const { f, auth, spawned } = setup();
  await auth.start();
  f.exit(1);
  await settle();
  expect(auth.status().state).toBe("failed");
  await auth.start();
  expect(spawned).toHaveLength(2);
});
