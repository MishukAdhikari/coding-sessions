import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createDocument, loadBody } from "./chat-test-dom.js";

/* public/github-auth.js against the page's real GitHub sheet markup: device sign-in steps, the
 * finished block, the token alternative, and resuming a login after the sheet was closed. */

const source = readFileSync(new URL("../public/github-auth.js", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const AWAITING = { state: "awaiting", userCode: "ABCD-1234", verificationUrl: "https://github.com/login/device" };

function page({ status = { installed: true, authenticated: false, account: null }, device = { state: "idle" } } = {}) {
  const document = loadBody(createDocument(), indexHtml);
  const $ = (id) => document.getElementById(id);
  const server = { status, device, tokenResult: { ok: true, account: "octocat" } };
  const calls = [];
  const timers = [];
  const toasts = [];
  const api = async (path, options = {}) => {
    calls.push(`${options.method ?? "GET"} ${path}`);
    if (path === "/api/github-auth/status") return server.status;
    if (path === "/api/github-auth/device/status") return server.device;
    if (path === "/api/github-auth/device/start") return server.device = server.startResult ?? { state: "starting" };
    if (path === "/api/github-auth/device/cancel") return server.device = { state: "cancelled" };
    if (path === "/api/github-auth/token") { if (server.tokenResult.error) throw new Error(server.tokenResult.error); return server.tokenResult; }
    if (path === "/api/github-auth/logout") return { ok: true };
    throw new Error(`unexpected ${path}`);
  };
  const context = {
    setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {},
    setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval() {},
  };
  context.window = context;
  runInNewContext(source, context);
  const auth = context.createGithubAuth({
    $, api, openSheet: () => { $("sheet-github").hidden = false; }, closeSheet: () => { $("sheet-github").hidden = true; auth.dismiss(); },
    copyText: async (t) => { toasts.push(`copied ${t}`); return true; }, showToast: (m) => toasts.push(m),
  });
  const tick = async () => { await timers.at(-1)(); await settle(); };
  return { $, auth, server, calls, toasts, tick, document };
}

test("a fresh sheet offers the sign-in button first, with the token form behind a link", async () => {
  const p = page();
  await p.auth.open(); await settle();
  expect(p.$("github-choice").hidden).toBe(false);
  expect(p.$("btn-github-device").textContent).toBe("Sign in with GitHub");
  expect(p.$("btn-github-device").classList.contains("btn-primary")).toBe(true);
  expect(p.$("form-github-token").hidden).toBe(true);
  expect(p.$("github-steps").hidden).toBe(true);
  expect(p.$("btn-github-logout").hidden).toBe(true);
  p.$("btn-github-use-token").click();
  expect(p.$("form-github-token").hidden).toBe(false);
  expect(p.$("github-choice").hidden).toBe(true);
});

test("starting shows the code, the GitHub link and the waiting step, and polling finishes it", async () => {
  const p = page();
  await p.auth.open(); await settle();
  p.server.startResult = AWAITING;
  p.$("btn-github-device").click(); await settle();
  expect(p.$("github-steps").hidden).toBe(false);
  expect(p.$("github-device-code").textContent).toBe("ABCD-1234");
  expect(p.$("github-device-link").hidden).toBe(false);
  expect(p.$("github-device-link").href).toBe("https://github.com/login/device");
  expect(p.$("github-device-wait").textContent).toBe("Waiting for you to approve on GitHub…");
  p.$("btn-github-copy").click(); await settle();
  expect(p.toasts).toContain("copied ABCD-1234");

  p.server.device = { state: "success", account: "octocat" };
  p.server.status = { installed: true, authenticated: true, account: "octocat" };
  await p.tick();
  expect(p.$("github-done").hidden).toBe(false);
  expect(p.$("github-done-title").textContent).toBe("GitHub is connected");
  expect(p.$("github-done-detail").textContent).toBe("Signed in as octocat. Sessions can clone, push and open pull requests.");
  expect(p.$("github-steps").hidden).toBe(true);
  expect(p.$("btn-github-close").textContent).toBe("Done");
  expect(p.$("btn-github-close").classList.contains("btn-primary")).toBe(true);
  expect(p.document.activeElement).toBe(p.$("btn-github-close"));
  expect(p.$("btn-github-logout").hidden).toBe(false);
});

test("an unexpected link from the server is never shown", async () => {
  const p = page();
  await p.auth.open(); await settle();
  p.server.startResult = { state: "awaiting", userCode: "ABCD-1234", verificationUrl: "https://evil.example/login/device" };
  p.$("btn-github-device").click(); await settle();
  expect(p.$("github-device-link").hidden).toBe(true);
});

test("closing the sheet stops polling but not the login; reopening resumes the code", async () => {
  const p = page();
  await p.auth.open(); await settle();
  p.server.startResult = AWAITING;
  p.$("btn-github-device").click(); await settle();
  p.auth.dismiss();
  p.$("sheet-github").hidden = true;
  expect(p.calls.filter((c) => c.includes("cancel"))).toHaveLength(0);
  await p.auth.open(); await settle();
  expect(p.$("github-steps").hidden).toBe(false);
  expect(p.$("github-device-code").textContent).toBe("ABCD-1234");
});

test("Cancel stops the server login and returns to the choice", async () => {
  const p = page();
  await p.auth.open(); await settle();
  p.server.startResult = AWAITING;
  p.$("btn-github-device").click(); await settle();
  p.$("btn-github-cancel").click(); await settle();
  expect(p.calls).toContain("POST /api/github-auth/device/cancel");
  expect(p.$("github-choice").hidden).toBe(false);
});

test("expired, failed and cancelled logins say so and offer Start again", async () => {
  for (const [device, text] of [
    [{ state: "expired" }, "code expired"],
    [{ state: "failed", error: "GitHub sign-in did not finish." }, "did not finish"],
    [{ state: "cancelled" }, "cancelled"],
  ]) {
    const p = page();
    await p.auth.open(); await settle();
    p.server.startResult = AWAITING;
    p.$("btn-github-device").click(); await settle();
    p.server.device = device;
    await p.tick();
    expect(p.$("github-problem").hidden).toBe(false);
    expect(p.$("github-device-message").textContent).toContain(text);
    expect(p.$("btn-github-retry").textContent).toBe("Start again");
    expect(p.$("btn-github-retry").classList.contains("btn-primary")).toBe(true);
  }
});

test("the token path says it is running gh auth login --with-token, then shows the finished block", async () => {
  const p = page();
  await p.auth.open(); await settle();
  p.$("btn-github-use-token").click();
  p.$("input-github-token").value = "ghp_" + "a".repeat(36);
  p.server.tokenResult = { ok: true, account: "octocat" };
  const submit = p.$("form-github-token").dispatch("submit");
  expect(submit.defaultPrevented).toBe(true);
  expect(p.$("github-status").textContent).toBe("Saving the token with gh auth login --with-token…");
  expect(p.$("btn-github-save").disabled).toBe(true);
  await settle();
  expect(p.$("github-done").hidden).toBe(false);
  expect(p.$("github-done-detail").textContent).toContain("Signed in as octocat.");
  expect(p.$("input-github-token").value).toBe("");
  expect(p.$("btn-github-save").disabled).toBe(false);
  expect(p.$("btn-github-close").textContent).toBe("Done");
});

test("an access warning stays visible under the finished block", async () => {
  const p = page();
  await p.auth.open(); await settle();
  p.server.tokenResult = { ok: true, account: "octocat", access_warning: "cannot read acme/app" };
  p.$("btn-github-use-token").click();
  p.$("input-github-token").value = "ghp_" + "a".repeat(36);
  p.$("form-github-token").dispatch("submit"); await settle();
  expect(p.$("github-done").hidden).toBe(false);
  expect(p.$("github-access-warning").hidden).toBe(false);
  expect(p.$("github-access-warning").textContent).toBe("cannot read acme/app");
});

test("reopening while already connected goes straight to the finished block; removing access resets", async () => {
  const p = page({ status: { installed: true, authenticated: true, account: "octocat" } });
  await p.auth.open(); await settle();
  expect(p.$("github-done").hidden).toBe(false);
  expect(p.$("github-done-detail").textContent).toContain("octocat");
  expect(p.$("btn-github-logout").hidden).toBe(false);
  p.$("btn-github-logout").click(); await settle();
  expect(p.$("github-done").hidden).toBe(true);
  expect(p.$("github-choice").hidden).toBe(false);
  expect(p.$("btn-github-close").textContent).toBe("Close");
});

test("without gh on the server the sign-in choices are disabled and the status says why", async () => {
  const p = page({ status: { installed: false, authenticated: false, account: null } });
  await p.auth.open(); await settle();
  expect(p.$("btn-github-device").disabled).toBe(true);
  expect(p.$("github-status").textContent).toContain("not installed");
});
