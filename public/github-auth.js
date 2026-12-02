/* Coding Sessions — GitHub access sheet: device sign-in (gh auth login --web) with a pasted
   token as the alternative. The code and link come from the server; the login itself stays
   in gh's store on the server. */
(() => {
  window.createGithubAuth = ({ $, api, openSheet, closeSheet, copyText, showToast }) => {
    const POLL_MS = 2000;
    let view = "choice"; // choice | steps | problem | token | done
    let poll = null;
    let generation = 0;
    let recheck = null;
    let connected = false;
    let installed = true;
    let account = null;
    let accessWarning = null;

    const sheetOpen = () => !$("sheet-github").hidden;
    const show = (id, on) => { $(id).hidden = !on; };

    function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }

    function render() {
      const done = view === "done";
      show("github-done", done);
      show("github-choice", view === "choice");
      show("github-steps", view === "steps");
      show("github-problem", view === "problem");
      show("form-github-token", view === "token");
      show("btn-github-logout", connected && (done || view === "choice" || view === "token"));
      show("github-access-warning", done && !!accessWarning);
      $("github-access-warning").textContent = done && accessWarning ? accessWarning : "";
      $("btn-github-device").disabled = !installed;
      $("btn-github-use-token").disabled = !installed;
      // The finished block says it all; the status line is for the other views.
      show("github-status", view === "choice" || view === "token");
      // Done is the one primary action once connected; otherwise the bottom button just closes.
      const close = $("btn-github-close");
      close.textContent = done ? "Done" : "Close";
      close.classList.toggle("btn-primary", done);
      close.classList.toggle("btn-ghost", !done);
      if (done) {
        $("github-done-title").textContent = "GitHub is connected";
        $("github-done-detail").textContent = account
          ? `Signed in as ${account}. Sessions can clone, push and open pull requests.`
          : "Sessions can clone, push and open pull requests.";
      }
    }

    function setStatusLine() {
      const el = $("github-status");
      if (!installed) el.textContent = "The GitHub CLI (gh) is not installed on the server — ask for it to be installed first.";
      else if (view === "token") el.textContent = "Paste a personal access token below.";
      else el.textContent = "Not connected.";
    }

    function showDone(who) {
      connected = true;
      if (who !== undefined) account = who;
      view = "done";
      render();
      $("btn-github-close").focus();
    }

    /** Ask the server who is signed in and keep the access warning in step. */
    async function refresh({ again = true } = {}) {
      clearTimeout(recheck);
      try {
        const s = await api("/api/github-auth/status");
        installed = s.installed !== false;
        connected = s.authenticated === true;
        account = connected ? (s.account ?? null) : null;
        accessWarning = connected ? (s.access_warning || null) : null;
        if (connected && !s.access_warning && s.access_checking && again && sheetOpen()) {
          // The server checks which configured repositories the token can read in the background: ask once more shortly.
          recheck = setTimeout(() => refresh({ again: false }), 4000);
        }
        if (view === "done" && sheetOpen()) render(); // a late access warning appears under the finished block
        return s;
      } catch (error) {
        $("github-status").textContent = error.message;
        return null;
      }
    }

    function showSteps(status) {
      view = "steps";
      render();
      const code = typeof status.userCode === "string" && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(status.userCode) ? status.userCode : "";
      $("github-device-code").textContent = code;
      $("btn-github-copy").hidden = !code;
      // Only GitHub's own device page is ever linked, whatever the server sent.
      const link = $("github-device-link");
      const url = status.verificationUrl === "https://github.com/login/device" ? status.verificationUrl : null;
      link.hidden = !url;
      if (url) link.href = url; else link.removeAttribute("href");
      $("github-device-wait").textContent = code ? "Waiting for you to approve on GitHub…" : "Asking GitHub for a code…";
    }

    function showProblem(message) {
      stopPoll();
      view = "problem";
      render();
      $("github-device-message").textContent = message;
    }

    async function onDeviceStatus(status, gen) {
      if (gen !== generation || !sheetOpen()) return;
      const state = status?.state;
      if (state === "starting" || state === "awaiting") { showSteps(status); return; }
      stopPoll();
      if (state === "success") {
        await refresh();
        if (gen !== generation) return;
        showDone(account ?? status.account ?? null);
        return;
      }
      if (state === "expired") showProblem("The sign-in code expired. Start again to get a new one.");
      else if (state === "cancelled") showProblem("Sign-in was cancelled.");
      else if (state === "failed") showProblem(status.error || "GitHub sign-in did not finish.");
      else { view = "choice"; setStatusLine(); render(); }
    }

    function startPoll(gen) {
      stopPoll();
      poll = setInterval(async () => {
        if (gen !== generation || !sheetOpen()) { stopPoll(); return; }
        try { await onDeviceStatus(await api("/api/github-auth/device/status"), gen); }
        catch (error) { showProblem(error.message || "Could not check the GitHub sign-in."); }
      }, POLL_MS);
    }

    async function startDevice() {
      const gen = ++generation;
      stopPoll();
      showSteps({ state: "starting" });
      try {
        const status = await api("/api/github-auth/device/start", { method: "POST" });
        if (gen !== generation || !sheetOpen()) return;
        await onDeviceStatus(status, gen);
        if (gen === generation && view === "steps") startPoll(gen);
      } catch (error) {
        if (gen === generation) showProblem(error.message || "Could not start the GitHub sign-in.");
      }
    }

    /** Called when the sheet opens: resume a login in progress, else the right starting view. */
    async function open() {
      const gen = ++generation;
      stopPoll();
      $("input-github-token").value = "";
      $("github-status").textContent = "Checking…";
      view = "choice";
      connected = false; accessWarning = null;
      render();
      openSheet("sheet-github");
      const [s, device] = await Promise.all([refresh(), api("/api/github-auth/device/status").catch(() => null)]);
      if (gen !== generation || !sheetOpen()) return;
      if (device && (device.state === "starting" || device.state === "awaiting")) {
        showSteps(device);
        startPoll(gen);
      } else if (connected) showDone();
      else { view = "choice"; setStatusLine(); render(); }
    }

    /** The sheet closed: stop polling, but leave the server login running so the code still works. */
    function dismiss() {
      generation++;
      stopPoll();
      clearTimeout(recheck);
    }

    $("btn-github-device").addEventListener("click", startDevice);
    $("btn-github-retry").addEventListener("click", startDevice);
    $("btn-github-cancel").addEventListener("click", async () => {
      generation++;
      stopPoll();
      await api("/api/github-auth/device/cancel", { method: "POST" }).catch(() => {});
      view = "choice";
      setStatusLine();
      render();
    });
    $("btn-github-copy").addEventListener("click", async () => {
      const copied = await copyText($("github-device-code").textContent || "");
      showToast(copied ? "Code copied" : "Couldn’t copy to clipboard");
    });
    const toToken = () => { view = "token"; setStatusLine(); render(); $("input-github-token").focus(); };
    $("btn-github-use-token").addEventListener("click", toToken);
    $("btn-github-problem-token").addEventListener("click", toToken);
    $("btn-github-back-device").addEventListener("click", () => { view = "choice"; setStatusLine(); render(); });

    $("form-github-token").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const token = $("input-github-token").value.trim();
      if (!token) return;
      const gen = generation;
      $("github-status").textContent = "Saving the token with gh auth login --with-token…";
      $("btn-github-save").disabled = true;
      try {
        const r = await api("/api/github-auth/token", { method: "POST", body: JSON.stringify({ token }) });
        $("input-github-token").value = "";
        if (gen !== generation) return;
        accessWarning = r.access_warning || null;
        showDone(r.account ?? null);
        if (r.access_checking && !r.access_warning) refresh(); // the check outlived the save: pick up its warning shortly
      } catch (e) {
        showToast(e.message);
        if (gen === generation) $("github-status").textContent = e.message;
      } finally {
        $("btn-github-save").disabled = false;
      }
    });

    $("btn-github-logout").addEventListener("click", async () => {
      try {
        await api("/api/github-auth/logout", { method: "POST" });
        showToast("GitHub access removed");
        connected = false; account = null; accessWarning = null;
        view = "choice";
        setStatusLine();
        render();
      } catch (e) { showToast(e.message); }
    });

    return { open, dismiss };
  };
})();
