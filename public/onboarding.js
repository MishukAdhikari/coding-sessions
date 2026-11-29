/* Coding Sessions — first-run setup. A new server asks for GitHub access first (it can be
   skipped: a server without private repositories needs none), then for at least one signed-in
   coding agent, which cannot be skipped: until one is signed in, New session opens this
   instead of the launch sheet. */
(() => {
  const SKIP_KEY = "cs-onboarding-github-skipped";

  /** Which step is next: "github", "agent" or "done". github and accounts are the answers of
      /api/github-auth/status and /api/agent-accounts; commands the registered Commands (each
      signs in with a stored token of its own, so one counts as a signed-in agent). */
  function onboardingStep({ github, accounts = [], commands = [], githubSkipped = false }) {
    // No gh on the server: nothing to connect here, and asking would block for good.
    const githubDone = github?.authenticated === true || github?.installed === false || githubSkipped;
    const agentDone = accounts.some((a) => a?.loggedIn === true) || commands.length > 0;
    if (!githubDone) return "github";
    if (!agentDone) return "agent";
    return "done";
  }

  function createOnboarding({ $, api, openSheet, closeSheet, currentSheet, registeredCommands = () => [],
    openGithub, openAgents, showToast = () => {} }) {
    let state = null; // the last reading: { step, github, accounts }
    let active = false; // the person is going through the steps: the step sheets come back here
    let checking = null;

    const skipped = () => { try { return localStorage.getItem(SKIP_KEY) === "1"; } catch { return false; } };
    const setSkipped = (on) => { try { on ? localStorage.setItem(SKIP_KEY, "1") : localStorage.removeItem(SKIP_KEY); } catch { /* private window */ } };

    /** Read both and render; null when the server could not say (never a reason to block). */
    function check() {
      checking ??= (async () => {
        const [github, accounts] = await Promise.all([
          api("/api/github-auth/status").catch(() => null),
          api("/api/agent-accounts").catch(() => null),
        ]);
        if (!github && !accounts) return null;
        const list = Array.isArray(accounts?.accounts) ? accounts.accounts : [];
        // An unreadable accounts list must not lock anyone out of starting a session.
        const step = !accounts && onboardingStep({ github, githubSkipped: skipped() }) !== "github" ? "done"
          : onboardingStep({ github, accounts: list, commands: registeredCommands(), githubSkipped: skipped() });
        state = { step, github, accounts: list };
        render();
        return step;
      })().finally(() => { checking = null; });
      return checking;
    }

    function render() {
      if (!state) return;
      const { step, github, accounts } = state;
      const githubStatus = $("onboarding-github-status");
      const unreadable = Array.isArray(github?.access_problems) ? github.access_problems.map(p => p?.target).filter(Boolean) : [];
      if (github?.authenticated && unreadable.length) { githubStatus.textContent = `Connected as ${github.account ?? "your account"}, but the token cannot read ${unreadable.join(", ")}`; githubStatus.dataset.tone = "warning"; }
      else if (github?.authenticated) { githubStatus.textContent = `Connected as ${github.account ?? "your account"}`; githubStatus.dataset.tone = "positive"; }
      else if (github?.installed === false) { githubStatus.textContent = "Not available: gh is not installed on this server"; githubStatus.dataset.tone = "warning"; }
      else if (skipped()) { githubStatus.textContent = "Skipped"; githubStatus.dataset.tone = "warning"; }
      else { githubStatus.textContent = "Not connected"; delete githubStatus.dataset.tone; }
      $("btn-onboarding-github").textContent = github?.authenticated ? "Change GitHub access" : "Connect GitHub";
      $("btn-onboarding-github-skip").hidden = step !== "github";

      const signedIn = accounts.filter((a) => a?.loggedIn === true);
      const commands = registeredCommands();
      const agentStatus = $("onboarding-agent-status");
      if (signedIn.length || commands.length) {
        const names = [...signedIn.map((a) => AGENT_NAMES[a.provider] ?? a.provider), ...commands.map((c) => c.label ?? c.provider)];
        agentStatus.textContent = `Signed in: ${names.join(", ")}`;
        agentStatus.dataset.tone = "positive";
      } else { agentStatus.textContent = "No agent signed in yet"; delete agentStatus.dataset.tone; }
      // GitHub comes first: the agent step opens once it is done or skipped.
      $("btn-onboarding-agent").disabled = step === "github";
      $("onboarding-step-github").dataset.state = step === "github" ? "current" : "done";
      $("onboarding-step-agent").dataset.state = step === "agent" ? "current" : step === "done" ? "done" : "todo";
      $("btn-onboarding-done").hidden = step !== "done";
      $("onboarding-required").hidden = step === "done";
    }

    function open() {
      active = true;
      openSheet("sheet-onboarding");
      render();
    }

    /** After sign-in, once nothing else is open: show the steps when one is left. */
    async function maybeOpen() {
      if (currentSheet()) return;
      const step = await check();
      if (step && step !== "done" && !currentSheet()) open();
    }

    /** Before New session: true to go on, false when the steps were shown instead. */
    async function gate() {
      if (state?.step === "done") return true;
      const step = await check();
      if (step === null || step === "done") return true;
      open();
      return false;
    }

    /** A sheet was closed by the person (not replaced by another): bring the steps back after one a step opened. */
    function sheetClosed(id) {
      if (id === "sheet-onboarding") { active = false; return; }
      if (id === "sheet-welcome") { setTimeout(maybeOpen, 350); return; }
      // Any sheet a step led to (GitHub access, Agent authentication and the sign-in sheets it opens).
      if (!active) return;
      setTimeout(async () => {
        if (currentSheet()) return;
        const step = await check();
        if (currentSheet()) return;
        if (step === "done") { active = false; showToast("You're set up: start a session"); return; }
        open();
      }, 350);
    }

    $("btn-onboarding-github").addEventListener("click", () => openGithub());
    $("btn-onboarding-github-skip").addEventListener("click", () => {
      setSkipped(true);
      check();
    });
    $("btn-onboarding-agent").addEventListener("click", () => openAgents());
    $("btn-onboarding-done").addEventListener("click", () => { active = false; closeSheet(); });

    return { check, maybeOpen, gate, sheetClosed, ready: () => state?.step === "done", isActive: () => active, resetSkip: () => setSkipped(false) };
  }

  const AGENT_NAMES = { claude: "Claude Code", codex: "Codex", "command-code": "Command Code" };

  window.onboardingStep = onboardingStep;
  window.createOnboarding = createOnboarding;
})();
