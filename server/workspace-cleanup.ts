import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { commandCodeProjectDirName } from "./command-code";

const DELETED_SUFFIX = " (deleted)";

/** Is `cwd` the workspace or inside it? Linux reports a removed folder as "<path> (deleted)". */
export function isInsideWorkspace(workspace: string, cwd: string | null): boolean {
  if (!cwd) return false;
  const path = cwd.endsWith(DELETED_SUFFIX) ? cwd.slice(0, -DELETED_SUFFIX.length) : cwd;
  return path === workspace || path.startsWith(workspace + "/");
}

/** What agents keep about a folder outside it: Claude's history and logs, Command Code's history. */
export function agentStatePaths(workspace: string, home: string): string[] {
  const claudeName = workspace.replace(/[^a-zA-Z0-9]/g, "-");
  return [
    join(home, ".claude", "projects", claudeName),
    join(home, ".cache", "claude-cli-nodejs", claudeName),
    join(home, ".commandcode", "projects", commandCodeProjectDirName(workspace)),
  ];
}

/**
 * The agent state that belongs to `workspace` alone. Agents name a folder's state by
 * flattening its path, so `my_app` and `my-app` share one directory: state another
 * folder in `others` also maps to is left, or deleting one workspace wipes its
 * neighbour's history.
 */
export function unsharedAgentStatePaths(workspace: string, others: Iterable<string>, home: string): string[] {
  const shared = new Set<string>();
  for (const other of others) if (other !== workspace) for (const path of agentStatePaths(other, home)) shared.add(path);
  return agentStatePaths(workspace, home).filter((path) => !shared.has(path));
}

export interface LinkedWorktree { path: string; detached: boolean; prunable: boolean }

/** The linked worktrees in `git worktree list --porcelain` output; the first entry is the main one and is left out. */
export function parseLinkedWorktrees(porcelain: string): LinkedWorktree[] {
  const entries = porcelain.split(/\r?\n\r?\n/).map((block) => block.split(/\r?\n/).filter(Boolean)).filter((lines) => lines.length > 0);
  return entries.slice(1).flatMap((lines) => {
    const path = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
    if (!path) return [];
    return [{ path, detached: lines.includes("detached"), prunable: lines.some((l) => l === "prunable" || l.startsWith("prunable ")) }];
  });
}

export interface WorkspaceUsers {
  live: Array<{ name: string; project_path: string | null }>;  // sessions running now
  archived: Array<{ name: string; project_path: string | null }>;
  projects: Array<{ path: string; label: string }>;
}

/** Why a sibling worktree may not be deleted along with its workspace, or null when it may. */
export function worktreeBlocker(wt: string, users: WorkspaceUsers): string | null {
  const base = wt.slice(wt.lastIndexOf("/") + 1);
  const live = users.live.find((r) => isInsideWorkspace(wt, r.project_path));
  if (live) return `“${live.name}” is still running in worktree ${base} — end it first.`;
  const archived = users.archived.find((r) => isInsideWorkspace(wt, r.project_path));
  if (archived) return `Worktree ${base} belongs to archived session “${archived.name}” — delete that first.`;
  const project = users.projects.find((r) => isInsideWorkspace(wt, r.path));
  if (project) return `Worktree ${base} is the project “${project.label || base}” — remove it first.`;
  return null;
}

/** `<wt>/.git` as it is on disk: a regular file's text, or null for a symlink, a folder or nothing. */
export function readGitPointer(wt: string): string | null {
  try {
    const file = join(wt, ".git");
    return lstatSync(file).isFile() ? readFileSync(file, "utf8") : null;
  } catch { return null; }
}

/**
 * Is `wt` still a linked worktree of `workspace`? git keeps listing a path after its folder was
 * deleted and something else made there, so the folder must say so itself: `.git` is a file whose
 * `gitdir:` points into `<workspace>/.git/worktrees/`.
 */
export function isOurWorktree(wt: string, workspace: string, readPointer: (wt: string) => string | null = readGitPointer): boolean {
  const gitdir = /^gitdir:[ \t]*(.+?)\s*$/m.exec(readPointer(wt) ?? "")?.[1];
  if (!gitdir) return false;
  const target = resolve(isAbsolute(gitdir) ? gitdir : join(wt, gitdir));
  return target.startsWith(resolve(workspace, ".git", "worktrees") + "/");
}
