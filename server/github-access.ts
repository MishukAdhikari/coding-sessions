/**
 * Whether the stored GitHub token can read what this server is configured for: the
 * default repository (CS_DEFAULT_REPO) and the owners whose repositories are listed
 * (CS_GITHUB_OWNERS). GitHub accepting a token says nothing about this: a fine-grained
 * token limited to one personal repository signs in fine, and every launch from the
 * default repository then fails to clone.
 *
 * Reasons are fixed phrases picked from GitHub's HTTP status and message, never gh's
 * own output, so a token can never reach a response, a log or the MCP tools.
 */

export type GhRunner = (args: string[], timeoutMs: number) => Promise<{ code: number; text: string }>;

export type AccessStatus = "readable" | "not_found" | "sso" | "forbidden" | "unauthorized" | "empty" | "unreachable" | "error";

export interface AccessTarget {
  kind: "repo" | "owner";
  /** owner/repo for the default repository, the owner name for an owner. */
  target: string;
  readable: boolean;
  status: AccessStatus;
  /** A short, token-free phrase; absent when readable. */
  reason?: string;
}

export interface GithubAccessReport {
  /** false when nothing is configured: no default repository and no owners. */
  configured: boolean;
  default_repo: AccessTarget | null;
  owners: AccessTarget[];
  /** The targets that are not readable. */
  problems: AccessTarget[];
  /** The text to show the operator, or null when everything configured is readable. */
  warning: string | null;
  checked_at: number;
}

export interface GithubAccessConfig {
  defaultRepo: string;
  owners: string[];
}

const TIMEOUT_MS = 8_000;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;
const OWNER_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/;

const REASONS: Record<Exclude<AccessStatus, "readable">, string> = {
  not_found: "not visible to this token (GitHub answered 404)",
  sso: "blocked by the organization's SAML single sign-on (GitHub answered 403)",
  forbidden: "refused for this token (GitHub answered 403)",
  unauthorized: "GitHub no longer accepts the token (401)",
  empty: "no repositories visible to this token",
  unreachable: "GitHub did not answer in time",
  error: "GitHub could not be asked",
};

/** Read GitHub's answer into a status; the raw text is never kept. */
export function classifyGhFailure(code: number, text: string): Exclude<AccessStatus, "readable" | "empty"> {
  if (code === 124) return "unreachable";
  if (/SAML|single sign-on|\bSSO\b/i.test(text)) return "sso";
  if (/HTTP 404|Not Found|Could not resolve to a/i.test(text)) return "not_found";
  if (/HTTP 401|Bad credentials/i.test(text)) return "unauthorized";
  if (/HTTP 403|Forbidden|Resource not accessible/i.test(text)) return "forbidden";
  if (/timed? ?out|could not resolve host|connection refused|network/i.test(text)) return "unreachable";
  return "error";
}

const target = (kind: AccessTarget["kind"], name: string, status: AccessStatus): AccessTarget =>
  status === "readable" ? { kind, target: name, readable: true, status } : { kind, target: name, readable: false, status, reason: REASONS[status] };

export async function checkRepo(repo: string, run: GhRunner): Promise<AccessTarget> {
  const r = await run(["api", `repos/${repo}`, "--jq", ".full_name"], TIMEOUT_MS);
  if (r.code === 0 && r.text.trim()) return target("repo", repo, "readable");
  return target("repo", repo, classifyGhFailure(r.code, r.text));
}

export async function checkOwner(owner: string, run: GhRunner): Promise<AccessTarget> {
  const r = await run(["repo", "list", owner, "--limit", "1", "--json", "nameWithOwner"], TIMEOUT_MS);
  if (r.code !== 0) return target("owner", owner, classifyGhFailure(r.code, r.text));
  let list: unknown;
  try { list = JSON.parse(r.text); } catch { return target("owner", owner, "error"); }
  return target("owner", owner, Array.isArray(list) && list.length > 0 ? "readable" : "empty");
}

const LIKELY_CAUSES = [
  "a fine-grained token whose resource owner is not that account or organization, or that does not include the repository",
  "an organization that requires its approval of fine-grained tokens (the request is still pending)",
  "a classic token not authorized for the organization's SAML single sign-on",
  "a token without the repo scope, which private repositories need",
];

/** The operator-facing warning for the problems found, or null when there are none. */
export function accessWarning(problems: AccessTarget[]): string | null {
  if (!problems.length) return null;
  const list = problems.map((p) => `${p.target} (${p.kind === "repo" ? "default repository" : "owner"}: ${p.reason})`).join("; ");
  return `GitHub accepted the token, but it cannot read ${list}. `
    + `New sessions from ${problems.length === 1 ? "it" : "these"} will fail to clone. `
    + `Likely causes: ${LIKELY_CAUSES.join("; ")}. `
    + "What to do: on GitHub, edit the token (or create a new one) so it can read these repositories, "
    + "authorize it for single sign-on or wait for the organization's approval if it asks for one, "
    + "then paste it again in GitHub access. The token was saved; repositories it can read work now.";
}

export async function checkGithubAccess(config: GithubAccessConfig, run: GhRunner, now = Date.now): Promise<GithubAccessReport> {
  const repo = REPO_RE.test(config.defaultRepo.trim()) ? config.defaultRepo.trim() : "";
  const owners = [...new Set(config.owners.map((o) => o.trim()).filter((o) => OWNER_RE.test(o)))];
  if (!repo && !owners.length) {
    return { configured: false, default_repo: null, owners: [], problems: [], warning: null, checked_at: now() };
  }
  const [defaultRepo, ...ownerResults] = await Promise.all([
    repo ? checkRepo(repo, run) : Promise.resolve(null),
    ...owners.map((o) => checkOwner(o, run)),
  ]);
  const problems = [defaultRepo, ...ownerResults].filter((t): t is AccessTarget => !!t && !t.readable);
  return { configured: true, default_repo: defaultRepo, owners: ownerResults as AccessTarget[], problems, warning: accessWarning(problems), checked_at: now() };
}

/** A cached checker: one report per few minutes, like the repository list. */
export function createGithubAccess(options: { run: GhRunner; config: () => GithubAccessConfig; ttlMs?: number; now?: () => number }) {
  const ttl = options.ttlMs ?? 300_000;
  const now = options.now ?? Date.now;
  let cache: { key: string; report: GithubAccessReport } | null = null;
  let inflight: Promise<GithubAccessReport> | null = null;
  const keyOf = (c: GithubAccessConfig) => JSON.stringify([c.defaultRepo, c.owners]);
  return {
    async report(force = false): Promise<GithubAccessReport> {
      const config = options.config();
      const key = keyOf(config);
      if (!force && cache && cache.key === key && now() - cache.report.checked_at < ttl) return cache.report;
      if (!force && inflight) return inflight;
      const p = checkGithubAccess(config, options.run, now).then((report) => { cache = { key, report }; return report; });
      inflight = p;
      try { return await p; } finally { if (inflight === p) inflight = null; }
    },
    /** The last report, without asking GitHub. */
    cached: (): GithubAccessReport | null => cache?.report ?? null,
    /**
     * Never waits on GitHub: the cached report for the current configuration, or null.
     * When it is missing or stale, a check starts in the background and checking is true.
     */
    peek(): { report: GithubAccessReport | null; checking: boolean } {
      const key = keyOf(options.config());
      const current = cache && cache.key === key ? cache.report : null;
      const fresh = !!current && now() - current.checked_at < ttl;
      if (!fresh) void this.report().catch(() => {});
      return { report: current, checking: !fresh };
    },
    invalidate(): void { cache = null; },
  };
}

export type GithubAccess = ReturnType<typeof createGithubAccess>;

/**
 * Token shapes gh and git could print, masked before anything leaves the server. A bare
 * 40-hex string is masked only next to token context (after token, authorization, bearer
 * or password, or as a URL's userinfo), so a plain git SHA stays readable.
 */
export function redactTokens(text: string): string {
  return text
    .replace(/\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{22,})\b/g, "•••")
    .replace(/(\b(?:token|authorization|bearer|basic|password|passwd|pat)\b["']?\s*[:=]?\s*(?:(?:bearer|basic|token)\s+)?["']?)[0-9a-f]{40}\b/gi, "$1•••")
    .replace(/(:\/\/(?:[^\s/@:]*:)?)[0-9a-f]{40}(?=@)/gi, "$1•••");
}
