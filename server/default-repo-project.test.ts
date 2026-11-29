import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultRepoProject, workspaceNameFor } from "./default-repo-project";
import type { GithubAccessReport } from "./github-access";
import type { ProjectToolDeps } from "./project-tools";

const TOKEN = "ghp_" + "Z9y8X7w6V5".repeat(4);

function report(repo: string, readable: boolean): GithubAccessReport {
  return {
    configured: true,
    default_repo: readable
      ? { kind: "repo", target: repo, readable: true, status: "readable" }
      : { kind: "repo", target: repo, readable: false, status: "not_found", reason: "not visible to this token (GitHub answered 404)" },
    owners: [], problems: [], warning: null, checked_at: 0,
  };
}

function harness(options: { enabled?: boolean; prepareError?: string; taken?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cs-default-repo-"));
  const projects: Array<{ id: number; path: string; label: string; repo: string }> = [];
  const prepared: string[] = [];
  let lastRepo = "";
  const deps: ProjectToolDeps = {
    workspacesDir: root,
    async prepare(name, repo) {
      prepared.push(`${name} ${repo}`);
      if (options.prepareError) return { ok: false, error: options.prepareError };
      const ws = join(root, `cs-${name}`);
      mkdirSync(ws, { recursive: true });
      lastRepo = repo;
      return { ok: true, workspacePath: ws };
    },
    async status(name) { return { ok: true, state: options.taken?.includes(name) ? "resumable" : "none" }; },
    validate: (path) => ({ ok: true, path }),
    list: () => projects.map(({ id, path, label }) => ({ id, path, label })),
    insert: (path, label) => { if (!projects.some((p) => p.path === path)) projects.push({ id: projects.length + 1, path, label, repo: lastRepo }); },
    remove: () => false,
  };
  const logs: string[] = [];
  const project = createDefaultRepoProject({
    enabled: () => options.enabled ?? true,
    defaultRepo: () => "owner/repo",
    projects: deps,
    findProject: (repo) => projects.find((p) => p.repo === repo) ?? null,
    log: (line) => logs.push(line),
  });
  return { project, prepared, projects, logs };
}

test("prepared once after a readable token, and not again", async () => {
  const h = harness();
  const first = await h.project.run(report("owner/repo", true));
  expect(first).toMatchObject({ state: "ready", repo: "owner/repo", project_id: 1, existed: false });
  expect(h.prepared).toEqual(["repo owner/repo"]);
  expect(h.projects[0]?.label).toBe("owner/repo");
  const again = await h.project.run(report("owner/repo", true));
  expect(again).toMatchObject({ state: "ready", existed: true, project_id: 1 });
  expect(h.prepared.length).toBe(1);
  expect(h.projects.length).toBe(1);
});

test("two runs at once clone once", async () => {
  const h = harness();
  const [a, b] = await Promise.all([h.project.run(report("owner/repo", true)), h.project.run(report("owner/repo", true))]);
  expect(a).toEqual(b);
  expect(h.prepared.length).toBe(1);
});

test("not prepared when the token cannot read the default repository", async () => {
  const h = harness();
  expect(await h.project.run(report("owner/repo", false))).toEqual({ state: "idle" });
  expect(await h.project.run(null)).toEqual({ state: "idle" });
  expect(h.prepared).toEqual([]);
});

test("disabled by the setting", async () => {
  const h = harness({ enabled: false });
  expect(await h.project.run(report("owner/repo", true))).toEqual({ state: "off" });
  expect(h.project.state()).toEqual({ state: "off" });
  expect(h.prepared).toEqual([]);
});

test("a taken workspace name moves to the next free one", async () => {
  const h = harness({ taken: ["repo"] });
  await h.project.run(report("owner/repo", true));
  expect(h.prepared).toEqual(["repo-2 owner/repo"]);
});

test("a failure is kept with the exact add_project retry, and no token reaches it", async () => {
  const h = harness({ prepareError: `fatal: could not read Password for 'https://${TOKEN}@github.com'` });
  const r = await h.project.run(report("owner/repo", true));
  expect(r).toMatchObject({ state: "failed", repo: "owner/repo", retry: 'add_project {repo: "owner/repo", name: "repo"}' });
  expect(h.project.state()).toEqual(r);
  expect(JSON.stringify(r) + h.logs.join("\n")).not.toContain(TOKEN);
});

test("workspace names follow the workspace rules", () => {
  expect(workspaceNameFor("owner/repo")).toBe("repo");
  expect(workspaceNameFor("owner/my.app")).toBe("my-app");
  expect(workspaceNameFor("owner/.hidden")).toBe("hidden");
  expect(workspaceNameFor("owner/" + "x".repeat(40)).length).toBe(27);
});
