import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessWarning, checkGithubAccess, classifyGhFailure, createGithubAccess, redactTokens, type GhRunner } from "./github-access";
import { runGh } from "./github-auth";

const TOKEN = "github_pat_" + "A1b2C3d4E5".repeat(6);

/** A stub gh: answers by the command line, the way GitHub's CLI prints them. */
function stubGh(answers: Record<string, { code: number; text: string }>) {
  const calls: string[][] = [];
  const run: GhRunner = async (args) => {
    calls.push(args);
    const key = args.slice(0, 3).join(" ");
    return answers[key] ?? { code: 1, text: `unexpected ${key}` };
  };
  return { run, calls };
}

const READABLE = { code: 0, text: "owner/repo" };
const NOT_FOUND = { code: 1, text: `{"message":"Not Found","documentation_url":"…","status":"404"}\ngh: Not Found (HTTP 404)` };
const SSO = { code: 1, text: `gh: Resource protected by organization SAML enforcement. You must grant your Personal Access token access to this organization. (HTTP 403)\ntoken ${TOKEN}` };

test("a readable default repository and owner report no problem and no warning", async () => {
  const { run, calls } = stubGh({
    "api repos/owner/repo --jq": READABLE,
    "repo list example-org": { code: 0, text: `[{"nameWithOwner":"example-org/app"}]` },
  });
  const r = await checkGithubAccess({ defaultRepo: "owner/repo", owners: ["example-org"] }, run);
  expect(r.configured).toBe(true);
  expect(r.default_repo).toEqual({ kind: "repo", target: "owner/repo", readable: true, status: "readable" });
  expect(r.owners[0]).toMatchObject({ target: "example-org", readable: true });
  expect(r.problems).toEqual([]);
  expect(r.warning).toBeNull();
  expect(calls).toEqual([
    ["api", "repos/owner/repo", "--jq", ".full_name"],
    ["repo", "list", "example-org", "--limit", "1", "--json", "nameWithOwner"],
  ]);
});

test("a 404 on the default repository warns with the repository, the causes and the fix", async () => {
  const { run } = stubGh({ "api repos/owner/repo --jq": NOT_FOUND });
  const r = await checkGithubAccess({ defaultRepo: "owner/repo", owners: [] }, run);
  expect(r.problems).toEqual([{ kind: "repo", target: "owner/repo", readable: false, status: "not_found", reason: "not visible to this token (GitHub answered 404)" }]);
  expect(r.warning).toContain("owner/repo (default repository: not visible to this token (GitHub answered 404))");
  expect(r.warning).toContain("fine-grained token whose resource owner");
  expect(r.warning).toContain("requires its approval of fine-grained tokens");
  expect(r.warning).toContain("SAML single sign-on");
  expect(r.warning).toContain("repo scope");
  expect(r.warning).toContain("The token was saved");
});

test("a 403 that names SAML is reported as single sign-on, without gh's text or the token", async () => {
  const { run } = stubGh({ "api repos/example-org/app --jq": SSO });
  const r = await checkGithubAccess({ defaultRepo: "example-org/app", owners: [] }, run);
  expect(r.default_repo).toMatchObject({ status: "sso", readable: false, reason: "blocked by the organization's SAML single sign-on (GitHub answered 403)" });
  const out = JSON.stringify(r);
  expect(out).not.toContain(TOKEN);
  expect(out).not.toContain("You must grant");
});

test("an owner with no visible repositories is a problem; an unknown owner is not found", async () => {
  const { run } = stubGh({
    "repo list example-org": { code: 0, text: "[]" },
    "repo list nobody-here": { code: 1, text: "GraphQL: Could not resolve to a RepositoryOwner with the login of 'nobody-here'. (repositoryOwner)" },
  });
  const r = await checkGithubAccess({ defaultRepo: "", owners: ["example-org", "nobody-here"] }, run);
  expect(r.default_repo).toBeNull();
  expect(r.problems.map((p) => [p.target, p.status])).toEqual([["example-org", "empty"], ["nobody-here", "not_found"]]);
  expect(r.warning).toContain("example-org (owner: no repositories visible to this token)");
  expect(r.warning).toContain("New sessions from these will fail to clone.");
});

test("nothing configured: no GitHub call and nothing to say", async () => {
  const { run, calls } = stubGh({});
  const r = await checkGithubAccess({ defaultRepo: "", owners: [] }, run);
  expect(r).toMatchObject({ configured: false, default_repo: null, owners: [], problems: [], warning: null });
  expect(calls).toEqual([]);
  expect(accessWarning([])).toBeNull();
});

test("failures are classified from GitHub's status and timeouts", () => {
  expect(classifyGhFailure(124, "")).toBe("unreachable");
  expect(classifyGhFailure(1, "gh: Bad credentials (HTTP 401)")).toBe("unauthorized");
  expect(classifyGhFailure(1, "gh: Resource not accessible by personal access token (HTTP 403)")).toBe("forbidden");
  expect(classifyGhFailure(1, "something else")).toBe("error");
});

test("reports are cached for a few minutes and refreshed on demand or when the configuration changes", async () => {
  const { run, calls } = stubGh({ "api repos/owner/repo --jq": READABLE, "api repos/owner/other --jq": NOT_FOUND });
  let clock = 1_000;
  let repo = "owner/repo";
  const access = createGithubAccess({ run, config: () => ({ defaultRepo: repo, owners: [] }), now: () => clock });
  await access.report();
  await access.report();
  expect(calls.length).toBe(1);
  clock += 301_000;
  await access.report();
  expect(calls.length).toBe(2);
  await access.report(true);
  expect(calls.length).toBe(3);
  repo = "owner/other";
  expect((await access.report()).problems[0]?.target).toBe("owner/other");
  expect(access.cached()?.default_repo?.target).toBe("owner/other");
});

test("token shapes are masked; a plain git SHA is not", () => {
  const hex = "0123456789abcdef0123456789abcdef01234567";
  expect(redactTokens(`clone failed for ${TOKEN} and ghp_${"x".repeat(36)}`)).toBe("clone failed for ••• and •••");
  expect(redactTokens(`token ${hex}`)).toBe("token •••");
  expect(redactTokens(`Authorization: Bearer ${hex}`)).toBe("Authorization: Bearer •••");
  expect(redactTokens(`password=${hex}`)).toBe("password=•••");
  expect(redactTokens(`https://${hex}@github.com/owner/repo.git`)).toBe("https://•••@github.com/owner/repo.git");
  expect(redactTokens(`https://x-access-token:${hex}@github.com/owner/repo.git`)).toBe("https://x-access-token:•••@github.com/owner/repo.git");
  expect(redactTokens(`HEAD is now at ${hex} fix: something`)).toBe(`HEAD is now at ${hex} fix: something`);
  expect(redactTokens(`fatal: reference is not a tree: ${hex}`)).toBe(`fatal: reference is not a tree: ${hex}`);
});

test("peek never waits on GitHub: empty or stale answers checking and refreshes in the background", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const run: GhRunner = async () => { await gate; return READABLE; };
  let clock = 1_000;
  const access = createGithubAccess({ run, config: () => ({ defaultRepo: "owner/repo", owners: [] }), now: () => clock });
  expect(access.peek()).toEqual({ report: null, checking: true });
  release();
  await access.report();
  expect(access.peek()).toMatchObject({ checking: false, report: { problems: [] } });
  clock += 301_000;
  expect(access.peek()).toMatchObject({ checking: true, report: { configured: true } });
});

/* ---------- through a gh stub on PATH ---------- */

let bin = "";
const oldPath = process.env.PATH;
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "cs-gh-stub-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh
case "$*" in
  "api repos/owner/repo --jq .full_name") echo owner/repo ;;
  "api repos/example-org/private --jq .full_name") echo 'gh: Resource protected by organization SAML enforcement. (HTTP 403)' >&2; exit 1 ;;
  "repo list slow-org"*) sleep 5 ;;
  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac
`);
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${oldPath}`;
});
afterAll(() => { process.env.PATH = oldPath; rmSync(bin, { recursive: true, force: true }); });

test("the real gh runner: readable, SSO, 404 and a timeout", async () => {
  const run: GhRunner = (args, timeoutMs) => runGh(args, undefined, Math.min(timeoutMs, 500));
  const r = await checkGithubAccess({ defaultRepo: "owner/repo", owners: ["slow-org", "example-org"] }, run);
  expect(r.default_repo?.readable).toBe(true);
  expect(r.owners.map((o) => o.status)).toEqual(["unreachable", "not_found"]);
  const sso = await checkGithubAccess({ defaultRepo: "example-org/private", owners: [] }, run);
  expect(sso.default_repo?.status).toBe("sso");
});
