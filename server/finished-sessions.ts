/**
 * Finished sessions: a live session whose work has landed. Every pull request it opened
 * that GitHub has answered for is merged or closed, and its agent is not mid-turn, starting
 * or waiting on the member. Such a session only holds memory; ending it archives it, and
 * resume_session can bring it back.
 *
 * The MCP tools, the web app's "End finished sessions" button and the daily auto-cleanup
 * all decide with isFinished(), so they never disagree on which sessions qualify.
 */
import type { SessionActivity } from "./session-activity";

export interface PrLike { state?: string }

/** Activities where the agent may still be doing something, or needs the member. */
const BUSY: ReadonlySet<SessionActivity> = new Set(["starting", "running", "waiting", "ended"]);

/**
 * At least one PR GitHub confirmed, and every confirmed one merged or closed. A link GitHub
 * never answered for (an example URL, a repo out of reach) is "unknown" and is left out:
 * it neither keeps a session alive nor makes it finished on its own. Pure.
 */
export function prsDone(prs: readonly PrLike[]): boolean {
  const known = prs.filter((p) => p.state && p.state !== "unknown");
  return known.length > 0 && known.every((p) => p.state === "merged" || p.state === "closed");
}

/** Whether a session's work has landed and its agent is idle. Pure. */
export function isFinished(activity: SessionActivity, prs: readonly PrLike[]): boolean {
  return !BUSY.has(activity) && prsDone(prs);
}

export const FINISHED_HINT = "Every PR this session opened is merged or closed: end_session it (resume_session can bring it back), or end_finished_sessions for all of them.";

/* ---------- auto-cleanup ---------- */

export interface MetaStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export const AUTO_CLEANUP_DAYS_KEY = "auto_cleanup_days";
const FINISHED_SINCE_KEY = "auto_cleanup_finished_since";
const LAST_RUN_KEY = "auto_cleanup_last_run";
export const MAX_AUTO_CLEANUP_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Days a session must stay finished before the daily run ends it; 0 is off. */
export function autoCleanupDays(store: MetaStore): number {
  const n = Number(store.get(AUTO_CLEANUP_DAYS_KEY));
  return Number.isInteger(n) && n > 0 && n <= MAX_AUTO_CLEANUP_DAYS ? n : 0;
}

export function setAutoCleanupDays(store: MetaStore, value: unknown): { ok: true; days: number } | { ok: false; error: string } {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > MAX_AUTO_CLEANUP_DAYS) {
    return { ok: false, error: `days must be a whole number from 0 (off) to ${MAX_AUTO_CLEANUP_DAYS}.` };
  }
  store.set(AUTO_CLEANUP_DAYS_KEY, String(n));
  return { ok: true, days: n };
}

export function lastAutoCleanup(store: MetaStore): number | null {
  const n = Number(store.get(LAST_RUN_KEY));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readSince(store: MetaStore): Record<string, number> {
  try {
    const parsed = JSON.parse(store.get(FINISHED_SINCE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export interface Candidate { id: string; name: string; finished: boolean }

/**
 * Remember when each session was first seen finished, and forget a session that is no
 * longer finished (a new PR opened, the agent busy again) or no longer live, so its clock
 * starts over. Returns the map it stored.
 */
export function trackFinished(store: MetaStore, candidates: readonly Candidate[], now: number): Record<string, number> {
  const previous = readSince(store);
  const next: Record<string, number> = {};
  for (const c of candidates) {
    if (!c.finished) continue;
    const seen = previous[c.id];
    next[c.id] = typeof seen === "number" && seen >= 0 && seen <= now ? seen : now;
  }
  store.set(FINISHED_SINCE_KEY, JSON.stringify(next));
  return next;
}

export interface AutoCleanupDeps {
  store: MetaStore;
  now(): number;
  candidates(): Promise<Candidate[]>;
  end(id: string): Promise<{ ok: boolean; error?: string }>;
  log?(line: string): void;
}

export interface AutoCleanupResult {
  ran: boolean;
  days: number;
  ended: Array<{ id: string; name: string }>;
  failed: Array<{ id: string; name: string; error: string }>;
}

/**
 * One tick, run hourly: track finished sessions, and at most once a day end those that
 * have been finished for at least the configured number of days. Off (0 days) only tracks.
 */
export async function autoCleanupTick(deps: AutoCleanupDeps): Promise<AutoCleanupResult> {
  const now = deps.now();
  const candidates = await deps.candidates();
  const since = trackFinished(deps.store, candidates, now);
  const days = autoCleanupDays(deps.store);
  const result: AutoCleanupResult = { ran: false, days, ended: [], failed: [] };
  if (!days) return result;
  const last = lastAutoCleanup(deps.store);
  if (last !== null && now - last < DAY_MS) return result;
  deps.store.set(LAST_RUN_KEY, String(now));
  result.ran = true;
  for (const c of candidates) {
    const t = since[c.id];
    if (!c.finished || t === undefined || now - t < days * DAY_MS) continue;
    const r = await deps.end(c.id);
    if (r.ok) result.ended.push({ id: c.id, name: c.name });
    else result.failed.push({ id: c.id, name: c.name, error: r.error ?? "Couldn't end it." });
  }
  if (result.ended.length || result.failed.length) {
    deps.log?.(`auto-cleanup: ended ${result.ended.length} finished session(s)${result.failed.length ? `, ${result.failed.length} failed` : ""}`);
  }
  return result;
}
