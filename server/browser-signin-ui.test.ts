import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

interface FakeElement {
  hidden: boolean; disabled: boolean; value: string; textContent: string; src: string;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  handlers: Record<string, (event?: unknown) => unknown>;
  addEventListener(event: string, fn: (event?: unknown) => unknown): void;
  querySelectorAll(): never[]; focus(): void; removeAttribute(name: string): void; classes: Set<string>; classList: { toggle(name: string, on?: boolean): void };
}

function load(status: { state: string; message?: string; email?: string; queue?: Record<string, unknown> }, extraRoutes: Record<string, unknown> = {}) {
  // GitHub is connected unless a test says otherwise: the sign-in sheets only offer "Next: connect GitHub" when it is not.
  const routes: Record<string, unknown> = { "/api/github-auth/status": { installed: true, authenticated: true }, ...extraRoutes };
  const opened: string[] = [];
  const elements = new Map<string, FakeElement>();
  const $ = (id: string) => {
    if (!elements.has(id)) elements.set(id, { hidden: false, disabled: false, value: "", textContent: "", handlers: {},
      addEventListener(event, fn) { this.handlers[event] = fn; },
      querySelectorAll: () => [], removeAttribute() {}, focus() { focused = id; }, classes: new Set<string>(), src: "",
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300 }),
      classList: { toggle(name: string, on?: boolean) { const c = elements.get(id)!.classes; (on ?? !c.has(name)) ? c.add(name) : c.delete(name); } } });
    return elements.get(id)!;
  };
  $("sheet-browser").hidden = false;
  const posts: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let focused = "";
  const window: { createAgentAuth?: (dependencies: unknown) => unknown } = {};
  const timers: Array<() => unknown> = [];
  runInNewContext(readFileSync(new URL("../public/agent-auth.js", import.meta.url), "utf8"), {
    window, document: { querySelectorAll: () => [], querySelector: () => null },
    requestAnimationFrame: (fn: () => void) => fn(), setTimeout, clearTimeout,
    setInterval: (fn: () => unknown) => { timers.push(fn); return timers.length; }, clearInterval() {},
  });
  window.createAgentAuth!({ $,
    api: async (path: string, options?: { method: string }) => {
      if (options?.method === "POST") {
        posts.push(path);
        if (path in routes) return routes[path];
        if (path === "/api/browser-auth/input") bodies.push(JSON.parse(String((options as { body?: string }).body)));
        return { ok: true };
      }
      if (path in routes) return routes[path];
      return path === "/api/browser-auth/status" ? { queue: {}, ...status } : { accounts: [] };
    },
    openSheet() {}, closeSheet() {}, copyText() {}, showToast() {}, codexAuthSupported: () => true,
    commandCodeAuthSupported: () => true, capabilitiesResolved: () => true,
    openGithub: () => opened.push("github"),
  });
  const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
  const poll = async () => { await timers.at(-1)!(); await settle(); };
  return { $, posts, bodies, opened, status, routes, settle, poll, focused: () => focused };
}

test("once a code is emailed, Submit code is the only primary action", async () => {
  const t = load({ state: "idle", email: "owner@example.test" });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("btn-browser-start").hidden).toBe(false);
  expect(t.$("browser-account").textContent).toBe("Codes are emailed to owner@example.test.");
  expect(t.$("form-browser-code").hidden).toBe(true);

  t.$("btn-browser-start").handlers.click!();
  t.$("btn-browser-start").handlers.click!(); // a double click must not start twice
  await t.settle();
  expect(t.posts.filter(p => p === "/api/browser-auth/start")).toHaveLength(1);
  expect(t.$("btn-browser-start").hidden).toBe(true);

  t.status.state = "code_sent";
  await t.poll();
  expect(t.$("btn-browser-start").hidden).toBe(true);
  expect(t.$("form-browser-code").hidden).toBe(false);
  expect(t.$("btn-browser-resend").hidden).toBe(false);

  t.$("input-browser-code").value = "297744";
  t.$("form-browser-code").handlers.submit!({ preventDefault() {} });
  await t.settle();
  expect(t.posts).toContain("/api/browser-auth/code");
  expect(t.$("btn-browser-resend").hidden).toBe(true);
  await t.poll(); // still code_sent while the server checks it: the form must stay busy
  const submit = t.$("btn-browser-code-submit");
  expect(submit.disabled).toBe(true);
  expect(submit.classes.has("is-busy")).toBe(true);
  expect(submit.textContent).toBe("Signing in…");
  expect(t.$("input-browser-code").disabled).toBe(true);
  expect(t.$("input-browser-code").value).toBe("297744");

  t.status.state = "success";
  t.status.queue = { authExpired: true, failed: 2 }; // old failures are retried after this sign-in
  await t.poll();
  expect(t.$("browser-done").hidden).toBe(false);
  expect(t.$("browser-done-title").textContent).toBe("Signed in to claude.ai");
  expect(t.$("browser-done-detail").textContent).toBe("Retrying 2 chat deletions…");
  expect(t.$("browser-wait").hidden).toBe(true);
  expect(t.posts).toContain("/api/chat-queue/retry");
  expect(submit.disabled).toBe(false);
  expect(submit.classes.has("is-busy")).toBe(false);
  expect(t.$("btn-browser-start").hidden).toBe(false);
  expect(t.$("btn-browser-start").textContent).toBe("Sign in again");
  expect(t.$("btn-browser-start").classes.has("btn-link")).toBe(true);
  expect(t.$("btn-browser-start").classes.has("btn-big")).toBe(false);
  expect(t.$("form-browser-code").hidden).toBe(true);
  expect(t.$("btn-browser-resend").hidden).toBe(true);
});

test("an error offers a fresh start", async () => {
  const t = load({ state: "error", message: "bad code" });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("btn-browser-start").hidden).toBe(false);
  expect(t.$("btn-browser-start").textContent).toBe("Try again — email me a code");
  expect(t.$("form-browser-code").hidden).toBe(true);
});

test("an old success never hides sign-in once the login has expired", async () => {
  const t = load({ state: "success", queue: { authExpired: true, failed: 1 } });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("btn-browser-start").hidden).toBe(false);
  expect(t.$("btn-browser-start").textContent).toBe("Sign in — email me a code");
  expect(t.$("browser-wait").hidden).toBe(true);
  expect(t.posts).not.toContain("/api/chat-queue/retry");
});

test("a human check shows the live view and replays taps and drags", async () => {
  const t = load({ state: "human_check", message: "Solve it below." });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-live").hidden).toBe(false);
  expect(t.$("btn-browser-start").hidden).toBe(true);
  expect(t.$("form-browser-code").hidden).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 5));
  expect(t.$("browser-live-img").src).toStartWith("/api/browser-auth/screen?t=");

  const img = t.$("browser-live-img");
  img.handlers.pointerdown!({ clientX: 100, clientY: 150, pointerId: 1, preventDefault() {} });
  img.handlers.pointerup!({ clientX: 102, clientY: 151, pointerId: 1 });
  img.handlers.pointerdown!({ clientX: 40, clientY: 30, pointerId: 1, preventDefault() {} });
  img.handlers.pointerup!({ clientX: 360, clientY: 270, pointerId: 1 });
  await t.settle();
  expect(t.bodies).toEqual([
    { type: "click", x: 0.25, y: 0.5 },
    { type: "drag", x: 0.1, y: 0.1, x2: 0.9, y2: 0.9 },
  ]);

  t.status.state = "success";
  await t.poll();
  expect(t.$("browser-live").hidden).toBe(true);
});

test("a browser claude.ai refused is shown as such, without a check to solve or a primary retry", async () => {
  const t = load({ state: "blocked", email: "owner@example.test", message: "claude.ai refused this server's browser." });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-wait").textContent).toBe("claude.ai refused this server's browser.");
  expect(t.$("browser-live").hidden).toBe(true);
  expect(t.$("form-browser-code").hidden).toBe(true);
  const start = t.$("btn-browser-start");
  expect(start.textContent).toBe("Try again later");
  expect(start.classes.has("btn-primary")).toBe(false);
});

test("browser success hides the stale warning and email line, and Done is the primary action", async () => {
  const t = load({ state: "idle", email: "owner@example.test", queue: { authExpired: true, failed: 1 } });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-queue").hidden).toBe(false);
  expect(t.$("browser-account").hidden).toBe(false);
  expect(t.$("browser-done").hidden).toBe(true);
  expect(t.$("btn-browser-cancel").textContent).toBe("Close");

  t.$("btn-browser-start").handlers.click!();
  await t.settle();
  t.status.state = "success";
  await t.poll();
  expect(t.$("browser-queue").hidden).toBe(true);
  expect(t.$("browser-account").hidden).toBe(true);
  expect(t.$("browser-done").hidden).toBe(false);
  expect(t.$("btn-browser-cancel").textContent).toBe("Done");
  expect(t.$("btn-browser-cancel").classes.has("btn-primary")).toBe(true);
  expect(t.$("btn-browser-cancel").classes.has("btn-ghost")).toBe(false);
  expect(t.focused()).toBe("btn-browser-cancel");
  expect(t.$("btn-browser-start").hidden).toBe(false);
  expect(t.$("btn-browser-start").textContent).toBe("Sign in again");
});

test("browser success with nothing queued explains what the login is for", async () => {
  const t = load({ state: "success", queue: {} });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-done").hidden).toBe(false);
  expect(t.$("browser-done-detail").textContent).toBe("Chats you choose to delete when ending a session will be removed from Claude.");
  expect(t.posts).not.toContain("/api/chat-queue/retry");
});

test("browser success counts retries down, then says the deletions are done", async () => {
  const t = load({ state: "idle", queue: { authExpired: true, failed: 3 } });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  t.$("btn-browser-start").handlers.click!();
  await t.settle();
  t.status.state = "success";
  t.status.queue = { authExpired: true, failed: 3 };
  await t.poll();
  expect(t.$("browser-done-detail").textContent).toBe("Retrying 3 chat deletions…");
  t.status.queue = { pending: 1, failed: 0 };
  await t.poll();
  expect(t.$("browser-done-detail").textContent).toBe("Retrying 1 chat deletion…");
  t.status.queue = { pending: 0, failed: 0 };
  await t.poll();
  expect(t.$("browser-done-detail").textContent).toBe("All waiting chat deletions are done.");
});

test("reopening the browser sheet after a success starts from a clean sign-in", async () => {
  const t = load({ state: "success", queue: {} });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-done").hidden).toBe(false);
  t.status.state = "idle";
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-done").hidden).toBe(true);
  expect(t.$("btn-browser-cancel").textContent).toBe("Close");
  expect(t.$("btn-browser-cancel").classes.has("btn-primary")).toBe(false);
  expect(t.$("btn-browser-start").classes.has("btn-link")).toBe(false);
  expect(t.$("btn-browser-start").textContent).toBe("Sign in — email me a code");
});

test("an old success with an expired login still shows no finished block", async () => {
  const t = load({ state: "success", queue: { authExpired: true, failed: 1 } });
  t.$("btn-browser-auth").handlers.click!();
  await t.settle();
  expect(t.$("browser-done").hidden).toBe(true);
  expect(t.$("btn-browser-cancel").textContent).toBe("Close");
  expect(t.$("browser-queue").hidden).toBe(false);
});

test("Claude authorization success shows the finished block and a primary Done", async () => {
  const t = load({ state: "idle" }, { "/api/claude-auth/status": { running: true, authorized: false, url: "https://x.test", stage: "url" } });
  const sheetAuth = t.$("sheet-auth"); sheetAuth.hidden = false;
  // Opened through the exported auth sheet opener: the start button in settings calls beginClaudeAuth.
  const begin = t.$("btn-auth-restart").handlers.click!;
  begin();
  await t.settle();
  expect(t.$("auth-done").hidden).toBe(true);
  expect(t.$("btn-auth-cancel").textContent).toBe("Cancel");
  t.routes["/api/claude-auth/status"] = { running: false, authorized: true };
  await t.poll();
  expect(t.$("auth-done").hidden).toBe(false);
  expect(t.$("auth-done-title").textContent).toBe("Claude is signed in");
  expect(t.$("auth-done-detail").textContent).toBe("New sessions can start now.");
  expect(t.$("auth-wait").hidden).toBe(true);
  expect(t.$("btn-auth-cancel").textContent).toBe("Done");
  expect(t.$("btn-auth-cancel").classes.has("btn-primary")).toBe(true);
  expect(t.focused()).toBe("btn-auth-cancel");
  // Done only closes: there is no login run left to cancel.
  await t.$("btn-auth-cancel").handlers.click!();
  expect(t.posts).not.toContain("/api/claude-auth/cancel");
  // Starting over resets it.
  t.routes["/api/claude-auth/status"] = { running: true, authorized: false, stage: "url", url: "https://x.test" };
  begin();
  await t.settle();
  expect(t.$("auth-done").hidden).toBe(true);
  expect(t.$("btn-auth-cancel").textContent).toBe("Cancel");
});

test("Codex success shows the finished block and a primary Done, and a retry resets it", async () => {
  const t = load({ state: "idle" }, { "/api/codex-auth/start": { state: "success" } });
  t.$("sheet-codex-auth").hidden = false;
  t.$("btn-codex-auth-retry").handlers.click!();
  await t.settle();
  expect(t.$("codex-auth-done").hidden).toBe(false);
  expect(t.$("codex-auth-done-title").textContent).toBe("Codex is signed in");
  expect(t.$("codex-auth-done-detail").textContent).toBe("New Codex sessions can start now.");
  expect(t.$("codex-auth-region").hidden).toBe(true);
  expect(t.$("btn-codex-auth-close").textContent).toBe("Done");
  expect(t.$("btn-codex-auth-close").classes.has("btn-primary")).toBe(true);
  expect(t.focused()).toBe("btn-codex-auth-close");

  t.routes["/api/codex-auth/start"] = { state: "already_authenticated" };
  t.$("btn-codex-auth-retry").handlers.click!();
  await t.settle();
  expect(t.$("codex-auth-done-title").textContent).toBe("Codex was already signed in");

  t.routes["/api/codex-auth/start"] = { state: "failed", error: "nope" };
  t.$("btn-codex-auth-retry").handlers.click!();
  await t.settle();
  expect(t.$("codex-auth-done").hidden).toBe(true);
  expect(t.$("codex-auth-region").hidden).toBe(false);
  expect(t.$("btn-codex-auth-close").textContent).toBe("Close");
  expect(t.$("btn-codex-auth-close").classes.has("btn-primary")).toBe(false);
});

test("after Claude authorization, an unconnected GitHub becomes the primary next step", async () => {
  const t = load({ state: "idle" }, {
    "/api/claude-auth/status": { running: true, authorized: false, url: "https://x.test", stage: "url" },
    "/api/github-auth/status": { installed: true, authenticated: false },
  });
  t.$("sheet-auth").hidden = false;
  const begin = t.$("btn-auth-restart").handlers.click!;
  begin();
  await t.settle();
  expect(t.$("btn-auth-next-github").hidden).toBe(true);
  t.routes["/api/claude-auth/status"] = { running: false, authorized: true };
  await t.poll();
  await t.settle();
  expect(t.$("btn-auth-next-github").hidden).toBe(false);
  expect(t.$("btn-auth-cancel").textContent).toBe("Done");
  expect(t.$("btn-auth-cancel").classes.has("btn-primary")).toBe(false);
  expect(t.$("btn-auth-cancel").classes.has("btn-ghost")).toBe(true);
  expect(t.focused()).toBe("btn-auth-next-github");
  t.$("btn-auth-next-github").handlers.click!();
  expect(t.opened).toEqual(["github"]);
  // Starting over hides the offer again.
  t.routes["/api/claude-auth/status"] = { running: true, authorized: false, stage: "url", url: "https://x.test" };
  begin();
  await t.settle();
  expect(t.$("btn-auth-next-github").hidden).toBe(true);
});

test("after Codex authorization the same offer appears, but not when gh is missing", async () => {
  const t = load({ state: "idle" }, {
    "/api/codex-auth/start": { state: "success" },
    "/api/github-auth/status": { installed: true, authenticated: false },
  });
  t.$("sheet-codex-auth").hidden = false;
  t.$("btn-codex-auth-retry").handlers.click!();
  await t.settle();
  expect(t.$("btn-codex-auth-next-github").hidden).toBe(false);
  expect(t.$("btn-codex-auth-close").classes.has("btn-primary")).toBe(false);
  t.$("btn-codex-auth-next-github").handlers.click!();
  expect(t.opened).toEqual(["github"]);

  t.routes["/api/github-auth/status"] = { installed: false, authenticated: false };
  t.$("btn-codex-auth-retry").handlers.click!();
  await t.settle();
  expect(t.$("btn-codex-auth-next-github").hidden).toBe(true);
  expect(t.$("btn-codex-auth-close").classes.has("btn-primary")).toBe(true);
});

test("connected GitHub leaves the Claude and Codex finished blocks as they were", async () => {
  const t = load({ state: "idle" }, { "/api/codex-auth/start": { state: "success" } });
  t.$("sheet-codex-auth").hidden = false;
  t.$("btn-codex-auth-retry").handlers.click!();
  await t.settle();
  expect(t.$("btn-codex-auth-next-github").hidden).toBe(true);
  expect(t.$("btn-codex-auth-close").classes.has("btn-primary")).toBe(true);
  expect(t.focused()).toBe("btn-codex-auth-close");
});
