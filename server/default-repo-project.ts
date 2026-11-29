/**
 * The first session after install should not wait for a clone. Once GitHub access is
 * saved (or found working at startup) and the token can read the default repository,
 * the app clones that repository into the workspaces folder in the background and
 * registers it as a project, through the same path as MCP add_project. Repo launches
 * of it then fast-copy that clone (localBaseFor in sessions.ts) instead of cloning.
 *
 * Idempotent: when a project for the repository is already registered, nothing is
 * cloned. Never blocks the token save; a failure is kept for server_status with the
 * exact add_project call an agent can retry with. CS_PREPARE_DEFAULT_REPO=0 turns it off.
 */
import { addProject, type ProjectToolDeps } from "./project-tools";
import { redactTokens, type GithubAccessReport } from "./github-access";

export type DefaultRepoProjectState =
  | { state: "off" }
  | { state: "idle" }
  | { state: "preparing"; repo: string }
  | { state: "ready"; repo: string; project_id: number; path: string; existed: boolean }
  | { state: "failed"; repo: string; error: string; retry: string };

export interface DefaultRepoProjectDeps {
  enabled(): boolean;
  defaultRepo(): string;
  projects: ProjectToolDeps;
  /** The registered project already cloned from this repository, if any. */
  findProject(repo: string): { id: number; path: string } | null;
  log?(line: string): void;
}

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/;

/** A workspace name from owner/repo: the repository part, made to fit the name rules. */
export function workspaceNameFor(repo: string): string {
  const base = (repo.split("/")[1] ?? repo).replace(/\.git$/, "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^[-_]+/, "").slice(0, 27);
  return NAME_RE.test(base) ? base : "project";
}

export function createDefaultRepoProject(deps: DefaultRepoProjectDeps) {
  let state: DefaultRepoProjectState = { state: "idle" };
  let running: Promise<DefaultRepoProjectState> | null = null;
  const log = deps.log ?? ((line: string) => console.log(line));

  async function pickName(repo: string): Promise<string> {
    const base = workspaceNameFor(repo);
    for (let i = 1; i <= 9; i++) {
      const name = i === 1 ? base : `${base}-${i}`;
      const st = await deps.projects.status(name);
      if (st.ok && st.state === "none") return name;
    }
    return `${base}-${Date.now().toString(36).slice(-3)}`;
  }

  async function prepare(repo: string): Promise<DefaultRepoProjectState> {
    const existing = deps.findProject(repo);
    if (existing) return { state: "ready", repo, project_id: existing.id, path: existing.path, existed: true };
    state = { state: "preparing", repo };
    const name = await pickName(repo);
    const retry = `add_project {repo: "${repo}", name: "${name}"}`;
    try {
      const r = await addProject(deps.projects, { repo, name, label: repo });
      if (!r.ok) return { state: "failed", repo, error: redactTokens(r.error).slice(0, 300), retry };
      log(`default repository: ${repo} is ready as project ${r.project.id}`);
      return { state: "ready", repo, project_id: r.project.id, path: r.project.path, existed: false };
    } catch (e) {
      return { state: "failed", repo, error: redactTokens((e as Error).message ?? "failed").slice(0, 300), retry };
    }
  }

  const current = (): DefaultRepoProjectState => (deps.enabled() ? state : { state: "off" });

  return {
    state: current,
    /**
     * Prepare the default repository when the report says the token can read it.
     * Returns at once with a promise for the outcome; one run at a time.
     */
    run(report: GithubAccessReport | null): Promise<DefaultRepoProjectState> {
      const repo = deps.defaultRepo().trim();
      if (!deps.enabled() || !repo) return Promise.resolve(current());
      if (!report?.default_repo?.readable || report.default_repo.target !== repo) return Promise.resolve(state);
      if (running) return running;
      running = prepare(repo).then((next) => {
        state = next;
        if (next.state === "failed") log(`default repository: preparing ${repo} failed: ${next.error}`);
        return next;
      }).finally(() => { running = null; });
      return running;
    },
  };
}

export type DefaultRepoProject = ReturnType<typeof createDefaultRepoProject>;
