import { expect, test } from "bun:test";
import { agentStatePaths, isInsideWorkspace, unsharedAgentStatePaths } from "./workspace-cleanup";

const ws = "/home/example/workspaces/n-demo";

test("processes inside a workspace are found, even after the folder was removed", () => {
  expect(isInsideWorkspace(ws, ws)).toBe(true);
  expect(isInsideWorkspace(ws, `${ws}/node_modules/.bin`)).toBe(true);
  expect(isInsideWorkspace(ws, `${ws} (deleted)`)).toBe(true);
  expect(isInsideWorkspace(ws, `${ws}/sub (deleted)`)).toBe(true);
});

test("neighbouring folders and unknown cwds are left alone", () => {
  expect(isInsideWorkspace(ws, "/home/example/workspaces/n-demo-2")).toBe(false);
  expect(isInsideWorkspace(ws, "/home/example/workspaces")).toBe(false);
  expect(isInsideWorkspace(ws, null)).toBe(false);
});

test("agent state for a workspace is named the way each agent names it", () => {
  expect(agentStatePaths(ws, "/home/example")).toEqual([
    "/home/example/.claude/projects/-home-example-workspaces-n-demo",
    "/home/example/.cache/claude-cli-nodejs/-home-example-workspaces-n-demo",
    "/home/example/.commandcode/projects/home-example-workspaces-n-demo",
  ]);
});

test("state shared with a neighbour whose name differs only by _ and - is kept", () => {
  const under = "/home/example/workspaces/my_app";
  const dash = "/home/example/workspaces/my-app";
  expect(agentStatePaths(under, "/home/example")[0]).toBe(agentStatePaths(dash, "/home/example")[0]);
  expect(unsharedAgentStatePaths(under, [under, dash], "/home/example")).not.toContain(agentStatePaths(dash, "/home/example")[0]);
  expect(unsharedAgentStatePaths(under, [under, ws], "/home/example")).toEqual(agentStatePaths(under, "/home/example"));
});

test("linked worktrees are parsed from porcelain output, the main one left out", async () => {
  const { parseLinkedWorktrees } = await import("./workspace-cleanup");
  const out = [
    "worktree /w/main", "HEAD aaa", "branch refs/heads/main", "",
    "worktree /w/x", "HEAD bbb", "branch refs/heads/x", "",
    "worktree /w/d", "HEAD ccc", "detached", "",
    "worktree /w/gone", "HEAD ddd", "detached", "prunable gitdir file points to non-existent location", "",
  ].join("\n");
  expect(parseLinkedWorktrees(out)).toEqual([
    { path: "/w/x", detached: false, prunable: false },
    { path: "/w/d", detached: true, prunable: false },
    { path: "/w/gone", detached: true, prunable: true },
  ]);
  expect(parseLinkedWorktrees("worktree /w/main\nHEAD aaa\nbare\n")).toEqual([]);
  expect(parseLinkedWorktrees("")).toEqual([]);
});

test("a real sibling worktree is listed by git and parsed", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { parseLinkedWorktrees } = await import("./workspace-cleanup");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wt-")));
  const main = join(root, "main");
  mkdirSync(main);
  const git = (cwd: string, ...a: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd }).stdout.toString();
  git(main, "init", "-q");
  writeFileSync(join(main, "f"), "1");
  git(main, "add", ".");
  git(main, "commit", "-qm", "init");
  git(main, "worktree", "add", "-q", "../x", "-b", "x");
  writeFileSync(join(root, "x", "dirty"), "1");
  const list = parseLinkedWorktrees(git(main, "worktree", "list", "--porcelain"));
  expect(list).toEqual([{ path: join(root, "x"), detached: false, prunable: false }]);
  expect(git(join(root, "x"), "status", "--porcelain").trim()).not.toBe("");
});

test("a sibling worktree is blocked by live, archived and project rows, else free", async () => {
  const { worktreeBlocker } = await import("./workspace-cleanup");
  const wt = "/w/x";
  const none = { live: [], archived: [], projects: [] };
  expect(worktreeBlocker(wt, none)).toBeNull();
  expect(worktreeBlocker(wt, { ...none, live: [{ name: "a", project_path: "/w/x/sub" }] })).toBe("“a” is still running in worktree x — end it first.");
  expect(worktreeBlocker(wt, { ...none, live: [{ name: "a", project_path: "/w/xy" }] })).toBeNull();
  expect(worktreeBlocker(wt, { ...none, archived: [{ name: "old", project_path: "/w/x" }] })).toBe("Worktree x belongs to archived session “old” — delete that first.");
  expect(worktreeBlocker(wt, { ...none, projects: [{ path: "/w/x", label: "Proj" }] })).toBe("Worktree x is the project “Proj” — remove it first.");
  expect(worktreeBlocker(wt, { ...none, projects: [{ path: "/w/x", label: "" }] })).toBe("Worktree x is the project “x” — remove it first.");
});

test("only a folder whose .git points into the workspace's worktrees is ours", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { isOurWorktree } = await import("./workspace-cleanup");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "own-")));
  const ws = join(root, "ws");
  const other = join(root, "other");
  const mk = (name: string) => { const d = join(root, name); mkdirSync(d); return d; };
  const genuine = mk("genuine");
  writeFileSync(join(genuine, ".git"), `gitdir: ${ws}/.git/worktrees/genuine\n`);
  expect(isOurWorktree(genuine, ws)).toBe(true);
  const rel = mk("rel");
  writeFileSync(join(rel, ".git"), "gitdir: ../ws/.git/worktrees/rel\n");
  expect(isOurWorktree(rel, ws)).toBe(true);
  const replaced = mk("replaced");
  mkdirSync(join(replaced, ".git"));
  expect(isOurWorktree(replaced, ws)).toBe(false);
  const foreign = mk("foreign");
  writeFileSync(join(foreign, ".git"), `gitdir: ${other}/.git/worktrees/foreign\n`);
  expect(isOurWorktree(foreign, ws)).toBe(false);
  const escape = mk("escape");
  writeFileSync(join(escape, ".git"), `gitdir: ${ws}/.git/worktrees/../../../other\n`);
  expect(isOurWorktree(escape, ws)).toBe(false);
  const linked = mk("linked");
  writeFileSync(join(root, "real-git"), `gitdir: ${ws}/.git/worktrees/linked\n`);
  symlinkSync(join(root, "real-git"), join(linked, ".git"));
  expect(isOurWorktree(linked, ws)).toBe(false);
  expect(isOurWorktree(join(root, "missing"), ws)).toBe(false);
});

test("a worktree replaced by an unrelated repo is no longer ours, with real git", async () => {
  const { mkdtempSync, mkdirSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { isOurWorktree, parseLinkedWorktrees } = await import("./workspace-cleanup");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rep-")));
  const main = join(root, "main");
  mkdirSync(main);
  const git = (cwd: string, ...a: string[]) =>
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd }).stdout.toString();
  git(main, "init", "-q");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "worktree", "add", "-q", "../foo", "-b", "foo");
  const foo = join(root, "foo");
  expect(isOurWorktree(foo, main)).toBe(true);
  rmSync(foo, { recursive: true });
  mkdirSync(foo);
  git(foo, "init", "-q");
  const list = parseLinkedWorktrees(git(main, "worktree", "list", "--porcelain"));
  expect(list.map((w) => w.path)).toEqual([foo]);
  expect(isOurWorktree(foo, main)).toBe(false);
});
