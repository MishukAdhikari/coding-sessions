import { expect, test } from "bun:test";
import { autoCleanupDays, autoCleanupTick, isFinished, prsDone, setAutoCleanupDays, trackFinished, type Candidate, type MetaStore } from "./finished-sessions";

const store = (): MetaStore & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => { data.set(k, v); } };
};
const DAY = 24 * 60 * 60 * 1000;

test("prsDone needs a confirmed PR, and every confirmed one merged or closed", () => {
  expect(prsDone([])).toBe(false);
  expect(prsDone([{ state: "unknown" }])).toBe(false);
  expect(prsDone([{ state: "merged" }, { state: "closed" }, { state: "unknown" }])).toBe(true);
  expect(prsDone([{ state: "merged" }, { state: "open" }])).toBe(false);
  expect(prsDone([{ state: "merged" }, { state: "draft" }])).toBe(false);
});

test("isFinished leaves a busy, starting, asking or ended session alone", () => {
  const merged = [{ state: "merged" }];
  for (const a of ["finished", "ready", "connected", "failed"] as const) expect(isFinished(a, merged)).toBe(true);
  for (const a of ["running", "starting", "waiting", "ended"] as const) expect(isFinished(a, merged)).toBe(false);
});

test("setAutoCleanupDays accepts 0 to 365 and rejects anything else", () => {
  const s = store();
  expect(autoCleanupDays(s)).toBe(0);
  expect(setAutoCleanupDays(s, 7)).toEqual({ ok: true, days: 7 });
  expect(autoCleanupDays(s)).toBe(7);
  expect(setAutoCleanupDays(s, "3")).toEqual({ ok: true, days: 3 });
  for (const bad of [-1, 1.5, 366, "x", null, true]) expect(setAutoCleanupDays(s, bad).ok).toBe(false);
  expect(autoCleanupDays(s)).toBe(3);
});

test("trackFinished keeps the first time seen and restarts the clock once a session is not finished", () => {
  const s = store();
  expect(trackFinished(s, [{ id: "a", name: "a", finished: true }], 100)).toEqual({ a: 100 });
  expect(trackFinished(s, [{ id: "a", name: "a", finished: true }, { id: "b", name: "b", finished: true }], 200)).toEqual({ a: 100, b: 200 });
  expect(trackFinished(s, [{ id: "a", name: "a", finished: false }, { id: "b", name: "b", finished: true }], 300)).toEqual({ b: 200 });
  expect(trackFinished(s, [{ id: "a", name: "a", finished: true }], 400)).toEqual({ a: 400 });
});

test("autoCleanupTick ends sessions finished for the set days, at most once a day, and only tracks when off", async () => {
  const s = store();
  let now = 1_000;
  let candidates: Candidate[] = [
    { id: "old", name: "old", finished: true },
    { id: "busy", name: "busy", finished: false },
  ];
  const ended: string[] = [];
  const deps = { store: s, now: () => now, candidates: async () => candidates, end: async (id: string) => { ended.push(id); return { ok: true }; } };

  expect((await autoCleanupTick(deps)).ran).toBe(false); // off: tracking only
  setAutoCleanupDays(s, 2);
  now += DAY;
  const early = await autoCleanupTick(deps);
  expect(early.ran).toBe(true);
  expect(ended).toEqual([]); // finished one day, needs two

  candidates = [...candidates, { id: "new", name: "new", finished: true }];
  now += DAY / 2;
  expect((await autoCleanupTick(deps)).ran).toBe(false); // ran less than a day ago

  now += DAY;
  const due = await autoCleanupTick(deps);
  expect(due.ran).toBe(true);
  expect(due.ended.map((e) => e.id)).toEqual(["old"]);
  expect(ended).toEqual(["old"]);
});

test("autoCleanupTick reports a session it could not end", async () => {
  const s = store();
  setAutoCleanupDays(s, 1);
  let now = 0;
  const deps = { store: s, now: () => now, candidates: async () => [{ id: "x", name: "x", finished: true }], end: async () => ({ ok: false, error: "nope" }) };
  await autoCleanupTick(deps);
  now = 2 * DAY;
  expect((await autoCleanupTick(deps)).failed).toEqual([{ id: "x", name: "x", error: "nope" }]);
});
