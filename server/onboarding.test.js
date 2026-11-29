import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createDocument, loadBody } from "./chat-test-dom.js";

/* public/onboarding.js against the page's real markup: a new server asks for GitHub first,
 * then needs at least one signed-in agent before New session opens the launch sheet. */

const source = readFileSync(new URL("../public/onboarding.js", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const account = (provider, loggedIn = false) => ({ provider, installed: true, loggedIn });
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function page({ github = { installed: true, authenticated: false }, signedIn = [], commands = [], failing = [] } = {}) {
  const document = loadBody(createDocument(), indexHtml);
  const store = new Map();
  const sheets = [];
  let open = null;
  const server = { github, signedIn };
  const api = async (path) => {
    if (failing.includes(path)) throw new Error("offline");
    if (path === "/api/github-auth/status") return server.github;
    if (path === "/api/agent-accounts") return { accounts: ["codex", "claude", "command-code"].map((p) => account(p, server.signedIn.includes(p))) };
    throw new Error(`unexpected ${path}`);
  };
  const context = {
    document, setTimeout: (fn) => fn(), clearTimeout() {},
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
  };
  context.window = context;
  runInNewContext(source, context);
  const opened = [];
  const onboarding = context.createOnboarding({
    $: (id) => document.getElementById(id), api,
    openSheet: (id) => { sheets.push(id); open = id; },
    closeSheet: () => { open = null; },
    currentSheet: () => open,
    registeredCommands: () => commands,
    openGithub: () => opened.push("github"),
    openAgents: () => opened.push("agents"),
  });
  const $ = (id) => document.getElementById(id);
  return { $, onboarding, sheets, opened, server, close: (id) => { open = null; onboarding.sheetClosed(id); }, current: () => open, step: context.onboardingStep };
}

test("the step order: GitHub first, then an agent; no gh on the server is never a blocker", () => {
  const { step } = page();
  const github = { installed: true, authenticated: false };
  expect(step({ github, accounts: [] })).toBe("github");
  expect(step({ github, accounts: [account("claude", true)] })).toBe("github");
  expect(step({ github, githubSkipped: true, accounts: [] })).toBe("agent");
  expect(step({ github: { installed: false }, accounts: [] })).toBe("agent");
  expect(step({ github: { installed: true, authenticated: true }, accounts: [account("codex", false)] })).toBe("agent");
  expect(step({ github: { installed: true, authenticated: true }, accounts: [account("codex", true)] })).toBe("done");
  expect(step({ github: { installed: true, authenticated: true }, accounts: [], commands: [{ provider: "cmd:x" }] })).toBe("done");
});

test("a new server opens the steps; the agent step waits for GitHub; skipping GitHub unlocks it", async () => {
  const p = page();
  await p.onboarding.maybeOpen();
  expect(p.sheets).toEqual(["sheet-onboarding"]);
  expect(p.$("btn-onboarding-agent").disabled).toBe(true);
  expect(p.$("onboarding-step-github").dataset.state).toBe("current");
  expect(p.$("btn-onboarding-done").hidden).toBe(true);
  p.$("btn-onboarding-github").click();
  expect(p.opened).toEqual(["github"]);
  p.$("btn-onboarding-github-skip").click();
  await settle();
  expect(p.$("btn-onboarding-agent").disabled).toBe(false);
  expect(p.$("onboarding-step-agent").dataset.state).toBe("current");
  expect(p.$("onboarding-github-status").textContent).toBe("Skipped");
});

test("New session is held until an agent is signed in, then goes on", async () => {
  const p = page({ github: { installed: true, authenticated: true, account: "octo" } });
  expect(await p.onboarding.gate()).toBe(false);
  expect(p.current()).toBe("sheet-onboarding");
  expect(p.$("onboarding-github-status").textContent).toBe("Connected as octo");
  expect(p.$("onboarding-required").hidden).toBe(false);
  // The person signs in Claude Code from the agent step, then closes that sheet: done.
  p.$("btn-onboarding-agent").click();
  expect(p.opened).toEqual(["agents"]);
  p.server.signedIn = ["claude"];
  p.close("sheet-agent-auth");
  await settle();
  expect(p.current()).toBe(null);
  expect(await p.onboarding.gate()).toBe(true);
});

test("closing a step's sheet without finishing brings the steps back; closing the steps themselves does not", async () => {
  const p = page();
  await p.onboarding.maybeOpen();
  p.close("sheet-github");
  await settle();
  expect(p.current()).toBe("sheet-onboarding");
  p.close("sheet-onboarding");
  p.close("sheet-github");
  await settle();
  expect(p.current()).toBe(null);
});

test("a set-up server shows nothing; an unreachable server never blocks a session", async () => {
  const ready = page({ github: { installed: true, authenticated: true }, signedIn: ["codex"] });
  await ready.onboarding.maybeOpen();
  expect(ready.sheets).toEqual([]);
  expect(await ready.onboarding.gate()).toBe(true);
  const offline = page({ failing: ["/api/github-auth/status", "/api/agent-accounts"] });
  expect(await offline.onboarding.gate()).toBe(true);
  const accountsDown = page({ github: { installed: true, authenticated: true }, failing: ["/api/agent-accounts"] });
  expect(await accountsDown.onboarding.gate()).toBe(true);
});

test("the steps wait for the welcome sheet (passkey) to close", async () => {
  const p = page();
  p.close("sheet-welcome");
  await settle();
  expect(p.current()).toBe("sheet-onboarding");
});
