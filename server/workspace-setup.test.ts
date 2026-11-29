import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDatabaseSchema } from "./db-schema";
import { archiveManagedLaunch, failScreenlessCodexLaunch, type LaunchRow } from "./sessions";
import {
  SETUP_FAILED_MARK,
  checkRepoAccess,
  probeRepoAccess,
  readSetupFailure,
  redactSetupText,
  repoAccessError,
  setupFailureReason,
  setupStep,
} from "./workspace-setup";

const CLONE_404 = [
  "Cloning into '/srv/workspaces/demo'...",
  "remote: Repository not found.",
  "fatal: repository 'https://github.com/example-owner/private-repo.git/' not found",
].join("\n");

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "cs-setup-"));
}

test("a failed setup step stops the chain and marks its log; a good one runs what follows", async () => {
  const dir = scratch();
  try {
    const log = join(dir, "demo.setup.log");
    const failing = `${setupStep(dir, `echo ${JSON.stringify(CLONE_404)} >&2 && false`, log)} && echo AGENT_STARTED`;
    const bad = Bun.spawnSync(["bash", "-c", failing]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stdout.toString()).not.toContain("AGENT_STARTED");
    const text = readFileSync(log, "utf8");
    expect(text).toContain("Repository not found");
    expect(text.trimEnd().split("\n").pop()).toStartWith(SETUP_FAILED_MARK);

    const good = Bun.spawnSync(["bash", "-c", `${setupStep(dir, "echo cloned", log)} && echo AGENT_STARTED`]);
    expect(good.exitCode).toBe(0);
    expect(good.stdout.toString()).toContain("AGENT_STARTED");
    expect(readFileSync(log, "utf8")).not.toContain(SETUP_FAILED_MARK);
    expect(readSetupFailure(log, Date.now() - 1000)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the end reason is the last lines before the mark, credentials redacted", () => {
  const log = [
    "line 1", "line 2",
    "Cloning into 'demo'...\r",
    "remote: Invalid username or password.",
    "fatal: Authentication failed for 'https://someone:hunter2secret@github.com/example-owner/repo.git/'",
    "token ghp_abcdefghijklmnopqrstuvwxyz0123456789 and github_pat_11ABCDEFG0123456789_abcdefghijklmnop",
    "slack xoxb-1234567890-abcdefghij and Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    `${SETUP_FAILED_MARK} (exit 128)`,
  ].join("\n");
  const reason = setupFailureReason(log)!;
  expect(reason.split("\n")).toHaveLength(5);
  expect(reason).not.toContain("line 2");
  expect(reason).toContain("Authentication failed for 'https://[redacted]@github.com/example-owner/repo.git/'");
  for (const secret of ["hunter2secret", "ghp_abc", "github_pat_11", "xoxb-123", "abcdefghijklmnopqrstuvwxyz"]) expect(reason).not.toContain(secret);
  expect(setupFailureReason("Cloning into 'demo'...\ndone.")).toBeNull();
  expect(setupFailureReason(`${SETUP_FAILED_MARK} (exit 1)`)).toContain("no output");
  expect(redactSetupText("https://x-access-token:abc@github.com/o/r")).toBe("https://[redacted]@github.com/o/r");
});

test("a setup log from an older launch is never blamed", () => {
  const dir = scratch();
  try {
    const log = join(dir, "demo.setup.log");
    writeFileSync(log, `${CLONE_404}\n${SETUP_FAILED_MARK} (exit 128)\n`);
    expect(readSetupFailure(log, Date.now())).toContain("Repository not found");
    const hourAgo = (Date.now() - 3_600_000) / 1000;
    utimesSync(log, hourAgo, hourAgo);
    expect(readSetupFailure(log, Date.now())).toBeNull();
    expect(readSetupFailure(join(dir, "missing.setup.log"), 0)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a repository the app's GitHub access cannot read is refused with the fix", async () => {
  const denied = repoAccessError("example-owner/private-repo", { code: 128, err: "remote: Repository not found.\nfatal: repository 'https://github.com/example-owner/private-repo.git/' not found\n" });
  expect(denied).toContain("Can't read example-owner/private-repo with this server's GitHub access");
  expect(denied).toContain("private or not included in the app's GitHub access");
  expect(denied).toContain("GitHub access (gh)");
  expect(repoAccessError("o/r", { code: 128, err: "fatal: could not read Username for 'https://github.com': terminal prompts disabled" })).toContain("GitHub access");

  const offline = repoAccessError("o/r", { code: 128, err: "fatal: unable to access 'https://user:pw12345@github.com/o/r.git/': Could not resolve host: github.com" })!;
  expect(offline).toContain("git could not reach it");
  expect(offline).toContain("Could not resolve host");
  expect(offline).not.toContain("pw12345");

  // Readable, an empty repository (exit 2), or a check that could not tell: the launch goes ahead.
  expect(repoAccessError("o/r", { code: 0, err: "" })).toBeNull();
  expect(repoAccessError("o/r", { code: 2, err: "" })).toBeNull();
  expect(repoAccessError("o/r", { code: 143, err: "", timedOut: true })).toBeNull();
  expect(await checkRepoAccess("o/r", "u", async () => { throw new Error("boom"); })).toBeNull();
  const seen: string[] = [];
  expect(await checkRepoAccess("o/r", "https://github.com/o/r.git", async (url) => { seen.push(url); return { code: 128, err: "remote: Repository not found." }; })).toContain("o/r");
  expect(seen).toEqual(["https://github.com/o/r.git"]);
});

test("the probe asks git itself: a readable repository, an empty one, and a missing one", async () => {
  const dir = scratch();
  try {
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
    git("init", "-q", join(dir, "work"));
    git("-C", join(dir, "work"), "commit", "-q", "--allow-empty", "-m", "first");
    git("init", "-q", "--bare", join(dir, "empty.git"));
    expect((await probeRepoAccess(join(dir, "work"))).code).toBe(0);
    expect((await probeRepoAccess(join(dir, "empty.git"))).code).toBe(2);
    const missing = await probeRepoAccess(join(dir, "missing"));
    expect(missing.code).not.toBe(0);
    expect(repoAccessError("o/missing", missing)).not.toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const columns = "screen, name, project_path, created_at, claude_url, resume_id, remote_control, provider, launch_id, phase, error_message, resume_archive_id";

test("a session whose setup failed is archived with its reason and never resumed at boot", () => {
  const database = new Database(":memory:");
  applyDatabaseSchema(database);
  database.query("INSERT INTO launches (screen, name, project_path, created_at, provider, phase) VALUES ('cs-pr-review', 'pr-review', '/srv/workspaces/pr-review', 10, 'claude', 'ready')").run();
  const row = database.query(`SELECT ${columns} FROM launches WHERE screen = 'cs-pr-review'`).get() as LaunchRow;
  const reason = setupFailureReason(`${CLONE_404}\n${SETUP_FAILED_MARK} (exit 128)`);
  expect(archiveManagedLaunch(database, row, 20, null, "setup_failed", reason)).toBe(true);
  expect(database.query("SELECT name, end_reason, end_detail FROM archive").get()).toEqual({
    name: "pr-review", end_reason: "setup_failed", end_detail: reason,
  });
  // The after-boot pass only takes 'vanished' rows.
  expect(database.query("SELECT COUNT(*) AS n FROM archive WHERE end_reason = 'vanished'").get()).toEqual({ n: 0 });
  database.close();
});

test("a Codex launch whose setup failed keeps the reason as its error", () => {
  const database = new Database(":memory:");
  applyDatabaseSchema(database);
  database.query("INSERT INTO launches (screen, name, project_path, created_at, provider, phase, launch_id) VALUES ('cs-c', 'c', '/srv/workspaces/c', 10, 'codex', 'preparing', 'l1')").run();
  const row = database.query(`SELECT ${columns} FROM launches WHERE screen = 'cs-c'`).get() as LaunchRow;
  const failed = failScreenlessCodexLaunch(database, row, "fatal: repository 'https://github.com/o/r.git/' not found");
  expect(failed?.error_message).toBe("Workspace setup failed: fatal: repository 'https://github.com/o/r.git/' not found");
  database.close();
});
