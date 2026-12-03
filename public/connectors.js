/* Coding Sessions — outbound MCP connectors (Settings › External MCP connectors) */
(() => {
  const STATES = {
    connected: ["positive", "Connected", "The last test reached the server and listed its tools."],
    not_checked: ["neutral", "Not checked", "Test the connection to load the server’s tools."],
    needs_url: ["warning", "Needs URL", "Enter the server URL to use this connector. Any saved token is removed when you do."],
    auth_failed: ["warning", "Needs token", "The server refused the request. Add or replace the token."],
    forbidden: ["warning", "Access refused", "The server refused access. Check the token and its permissions."],
    blocked: ["warning", "Refused", "This server cannot be reached safely."],
    unavailable: ["warning", "Unavailable", "The server could not be reached or answered unexpectedly."],
    disabled: ["neutral", "Disabled", "No session can use this connector until you enable it."],
  };
  const PROVIDERS = [["claude", "Claude"], ["codex", "Codex"], ["command-code", "Command Code"], ["presets", "Agent presets"]];
  const OUTCOMES = { ok: "ok", tool_error: "tool error", denied: "denied", invalid: "invalid arguments", revoked: "revoked", rate_limited: "busy", blocked: "refused",
    auth: "token rejected", forbidden: "no permission", unavailable: "unavailable", timeout: "timed out", cancelled: "cancelled", protocol: "bad response", too_large: "too large", upstream_error: "server error", configured: "settings changed" };
  const icons = {
    positive: '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
    neutral: '<circle cx="12" cy="12" r="8"/>',
    warning: '<path d="m12 3 10 18H2Z"/><path d="M12 9v5m0 3v.01"/>',
  };
  const statusParts = (state) => {
    const [tone, label] = STATES[state] ?? STATES.not_checked;
    return { tone, label, icon: `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icons[tone]}</svg>` };
  };
  /** The server's own annotations, worded as claims. */
  const hintText = (hints) => {
    if (hints.readOnly === true) return "Server says: read-only";
    if (hints.destructive === true) return "Server says: may delete or overwrite";
    if (hints.readOnly === false) return "Server says: may change things";
    return "No hints from the server";
  };

  /** "Streamable HTTP (2026-07-28)", "HTTP+SSE (2024-11-05, deprecated)", "stdio (…)", or what is known before a check. */
  const transportText = (view) => {
    if (view.protocol?.label) return view.protocol.label;
    return view.transport === "stdio" ? "Local command (stdio), not checked yet" : "Remote (HTTPS), not checked yet";
  };
  /** Arguments are entered one per line; blank lines are dropped. */
  const argLines = (text) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  window.createConnectorsUI = ({ $, api, openSheet, showToast, agoStr, escapeHtml }) => {
    let connectors = [];
    let current = null;
    let busy = false;
    let removeArmed = false;
    let generation = 0; // a response applies only if nothing newer started after it
    let oauthUrls = null; // { callback_url, client_metadata_url } from the server's configured origin
    let disconnectArmed = false;
    let pendingSignIn = null; // a provider URL held back while a notice is shown
    let signInError = null; // { message, code } of the last failed sign-in start; shown inline until the next attempt

    const post = (path, body = {}) => api(path, { method: "POST", body: JSON.stringify(body) });
    const when = (ms) => ms ? agoStr(ms) : "never";
    const checkbox = (label, checked, onChange, { disabled = false, detail = "" } = {}) => {
      const row = document.createElement("label");
      row.className = "ws-row";
      const input = document.createElement("input");
      input.type = "checkbox"; input.checked = checked; input.disabled = disabled;
      input.addEventListener("change", () => {
        // Controls are disabled while a change is saving; never show a toggle that was not sent.
        if (busy) { input.checked = !input.checked; return; }
        onChange(input.checked, input);
      });
      const text = document.createElement("span");
      text.className = "connector-row-text";
      text.innerHTML = `${label}${detail ? `<span class="connector-row-detail">${detail}</span>` : ""}`;
      row.append(input, text);
      return row;
    };

    /* ---------- extra headers: names shown, values write-only ---------- */

    /** One editable header row. A saved header shows its name and an empty value that keeps the saved one. */
    function headerRow(container, name = "", saved = false) {
      const row = document.createElement("div");
      row.className = "connector-header-row";
      const nameInput = document.createElement("input");
      nameInput.className = "field"; nameInput.type = "text"; nameInput.value = name; nameInput.placeholder = "Header name, e.g. X-API-Key";
      nameInput.autocapitalize = "off"; nameInput.spellcheck = false; nameInput.setAttribute?.("aria-label", "Header name");
      const valueInput = document.createElement("input");
      valueInput.className = "field"; valueInput.type = "password"; valueInput.autocomplete = "new-password";
      valueInput.placeholder = saved ? "Saved; leave empty to keep" : "Value"; valueInput.setAttribute?.("aria-label", "Header value");
      const remove = document.createElement("button");
      remove.type = "button"; remove.className = "btn btn-ghost"; remove.textContent = "Remove";
      remove.addEventListener("click", () => row.remove?.());
      row.append(nameInput, valueInput, remove);
      row.headerInputs = { nameInput, valueInput };
      container.append(row);
      return row;
    }
    /** The rows as the server takes them: [{name, value?}], a missing value keeping the saved one. */
    function readHeaders(container) {
      const out = [];
      for (const row of container.children) {
        const inputs = row.headerInputs;
        if (!inputs) continue;
        const name = inputs.nameInput.value.trim();
        const value = inputs.valueInput.value;
        if (!name && !value) continue;
        out.push(value ? { name, value } : { name });
      }
      return out;
    }
    let headersFor = null; // the connector whose saved headers the editor shows
    function renderHeaders(view) {
      const saved = view.headers ?? [];
      const key = `${view.id}:${saved.join("\n")}`;
      if (headersFor === key) return; // keep what is being typed
      headersFor = key;
      const container = $("connector-headers");
      container.replaceChildren();
      for (const name of saved) headerRow(container, name, true);
    }

    /* ---------- local commands: secrets picked by name ---------- */

    let secretNames = null; // names of stored and source secrets, loaded once per opening
    async function loadSecretNames() {
      try {
        const data = await api("/api/secrets");
        const names = new Set((data.secrets ?? []).map(entry => entry.name));
        for (const source of data.sources ?? []) for (const name of source.names ?? []) names.add(name);
        secretNames = [...names].sort();
      } catch { secretNames = []; }
    }
    /** Checkboxes for every known secret name plus any already chosen; `chosen` is updated in place. */
    function renderSecretPicker(container, chosen) {
      container.replaceChildren();
      const names = [...new Set([...(secretNames ?? []), ...chosen])].sort();
      if (!names.length) { container.innerHTML = '<p class="hint connector-empty-hint">No secrets yet. Add them in Settings › Secrets first.</p>'; return; }
      for (const name of names) {
        const row = document.createElement("label");
        row.className = "ws-row";
        const input = document.createElement("input");
        input.type = "checkbox"; input.checked = chosen.has(name);
        input.addEventListener("change", () => { input.checked ? chosen.add(name) : chosen.delete(name); });
        const text = document.createElement("span");
        text.className = "connector-row-text";
        text.innerHTML = `<code>${escapeHtml(name)}</code>`;
        row.append(input, text);
        container.append(row);
      }
    }
    const addSecrets = new Set();
    let localSecrets = new Set();
    let localFor = null;
    function renderLocal(view) {
      const settings = view.local ?? { command: "", args: [], env_secrets: [], cwd: null };
      const key = `${view.id}:${JSON.stringify(settings)}`;
      if (localFor === key) return; // keep what is being typed
      localFor = key;
      $("input-connector-local-command").value = settings.command;
      $("input-connector-local-args").value = settings.args.join("\n");
      $("input-connector-local-cwd").value = settings.cwd ?? "";
      localSecrets = new Set(settings.env_secrets);
      renderSecretPicker($("connector-local-secrets"), localSecrets);
    }
    function showTransport() {
      const local = $("select-connector-transport").value === "stdio";
      $("connector-add-remote").hidden = local;
      $("connector-add-local").hidden = !local;
      $("input-connector-url").required = !local;
      $("input-connector-command").required = local;
      if (local) renderSecretPicker($("connector-add-secrets"), addSecrets);
    }

    function lock(locked) {
      for (const el of document.querySelectorAll("#sheet-connector input, #sheet-connector select, #sheet-connector textarea, #sheet-connector button:not([data-close]):not(.sheet-back):not(.sheet-close), #form-connector-add input, #form-connector-add select, #form-connector-add textarea, #form-connector-add button")) {
        if (locked) { el.dataset.wasDisabled = el.disabled ? "1" : ""; el.disabled = true; }
        // Restore only what this lock changed; controls rebuilt meanwhile keep their own state.
        else if (el.dataset.wasDisabled !== undefined) { el.disabled = el.dataset.wasDisabled === "1"; delete el.dataset.wasDisabled; }
      }
    }

    async function mutate(action, { onError } = {}) {
      if (busy) return null;
      busy = true;
      const mine = ++generation;
      lock(true);
      let failed = null;
      let result = null;
      try { result = await action(); if (result?.connector && mine === generation) current = result.connector; }
      catch (error) { failed = error; }
      busy = false;
      lock(false);
      // Navigation (open, Back, Close, another connector) bumps the generation: a late response
      // still happened on the server, but its result is not shown or acted on.
      if (mine !== generation) return null;
      if (failed) { if (!onError?.(failed)) showToast(failed.message); await load(); return null; }
      // UI state changes only here, after the guard; actions only talk to the server.
      if (result?.removed) current = null;
      renderDetail(); loadAudit();
      return result;
    }

    function renderList() {
      const wrap = $("connector-list");
      wrap.replaceChildren();
      for (const view of connectors) {
        const { tone, label, icon } = statusParts(view.state);
        const button = document.createElement("button");
        button.type = "button";
        button.className = "row-btn connector-row";
        const granted = view.granted_tools.length;
        const where = view.transport === "stdio" ? "Local command" : view.host ?? "No URL";
        button.innerHTML = `<span class="connector-row-name">${escapeHtml(view.name)}</span><span class="connection-status" data-tone="${tone}">${icon}${escapeHtml(label)}</span><span class="connection-detail">${escapeHtml(where)} · ${granted} ${granted === 1 ? "tool" : "tools"} granted</span>`;
        button.addEventListener("click", () => openDetail(view));
        wrap.append(button);
      }
    }

    function renderDetail() {
      const view = current;
      if (!view) return;
      $("connector-name").textContent = view.name;
      const local = view.transport === "stdio";
      $("connector-host").textContent = local ? view.local?.command ?? "" : view.url ?? "No URL";
      $("connector-transport").textContent = transportText(view);
      $("connector-remote-settings").hidden = local;
      $("form-connector-local").hidden = !local;
      $("connector-edit-url").hidden = local;
      $("btn-connector-edit-save").textContent = local ? "Save name" : "Save name and URL";
      if (local) renderLocal(view); else renderHeaders(view);
      const parts = statusParts(view.state);
      const { tone, icon } = parts;
      const label = view.state === "auth_failed" && view.auth?.mode === "oauth" ? "Needs sign-in" : parts.label;
      const state = $("connector-state");
      state.dataset.tone = tone;
      state.innerHTML = icon;
      state.append(document.createTextNode(label));
      $("connector-state-detail").textContent = view.check_detail || (STATES[view.state] ?? STATES.not_checked)[2];
      // A server-explained failure (HTTP statuses, short excerpts) reads best in a compact monospace block.
      $("connector-state-detail").classList?.toggle("hint-diagnostic", view.state === "unavailable" && !!view.check_detail);
      $("connector-server").textContent = view.server ? `${view.server.name}${view.server.version ? ` ${view.server.version}` : ""}` : "Not reported";
      const mode = view.auth?.mode ?? (view.credential.set ? "bearer" : "none");
      const oauth = view.auth?.oauth ?? null;
      $("connector-credential").textContent = mode === "oauth"
        ? (oauth?.state === "connected" ? "OAuth, signed in" : oauth?.state === "reconnect_required" ? "OAuth, sign in again" : "OAuth, not signed in")
        : mode === "bearer" ? (view.credential.set ? `Bearer token saved ${when(view.credential.set_at)}` : "Bearer token missing") : "None";
      if (local) {
        const names = view.local?.env_secrets ?? [];
        $("connector-credential").textContent = names.length ? `Secrets in its environment: ${names.join(", ")}` : "None";
      }
      renderAuth(view, mode, oauth);
      $("connector-namespace").textContent = `${view.namespace}__`;
      $("connector-checked").textContent = view.checked_at ? `${when(view.checked_at)}${view.last_ok_at ? ` · last OK ${when(view.last_ok_at)}` : ""}` : "Never";
      $("connector-tool-count").textContent = `${view.granted_tools.length} granted of ${view.discovered_count} offered`;
      $("btn-connector-check").disabled = !view.enabled || (!local && !view.url);
      $("connector-token-label").textContent = view.credential.set ? "Replace bearer token" : "Bearer token";
      $("btn-connector-token").textContent = view.credential.set ? "Replace token" : "Save token";
      $("btn-connector-token-remove").hidden = !view.credential.set;
      if (document.activeElement !== $("input-connector-rename")) $("input-connector-rename").value = view.name;
      if (document.activeElement !== $("input-connector-edit-url")) $("input-connector-edit-url").value = view.url ?? "";

      const tools = $("connector-tools");
      tools.replaceChildren();
      if (!view.tools.length) tools.innerHTML = '<p class="hint connector-empty-hint">No tools loaded yet. Test the connection to list them.</p>';
      for (const tool of view.tools) {
        const parts = [];
        if (tool.exposed && tool.exposed !== `${view.namespace}__${tool.name}`) parts.push(`Agents see <code>${escapeHtml(tool.exposed)}</code>`);
        if (!tool.exposed) parts.push("Cannot be granted: its agent-facing name collides with another tool’s");
        if (!tool.offered) parts.push("Granted earlier but not offered by the server now; calls are refused");
        const summary = (tool.title || (tool.description || "").split(/\n/)[0] || "").slice(0, 160);
        if (summary) parts.push(escapeHtml(summary));
        parts.push(`<span class="connector-hint">${escapeHtml(hintText(tool.hints))}</span>`);
        tools.append(checkbox(`<code>${escapeHtml(tool.name)}</code>`, tool.granted, (checked) => {
          const next = new Set(view.granted_tools);
          checked ? next.add(tool.name) : next.delete(tool.name);
          mutate(() => post(`/api/connectors/${view.id}/tools`, { tools: [...next] }));
        }, { disabled: !tool.exposed && !tool.granted, detail: parts.join("<br>") }));
      }

      const providers = $("connector-providers");
      providers.replaceChildren();
      for (const [id, label] of PROVIDERS) {
        providers.append(checkbox(label, view.default_providers.includes(id), (checked) => {
          const next = new Set(view.default_providers);
          checked ? next.add(id) : next.delete(id);
          mutate(() => post(`/api/connectors/${view.id}/providers`, { providers: [...next] }));
        }));
      }

      const launches = $("connector-launches");
      launches.replaceChildren();
      if (!view.launches.length) {
        launches.innerHTML = '<p class="hint connector-empty-hint">No running session was started with connector access. Sessions started before a connector was enabled get it when you resume them.</p>';
      }
      for (const launch of view.launches) {
        const agent = PROVIDERS.find(([id]) => id === launch.agent)?.[1] ?? launch.agent;
        launches.append(checkbox(escapeHtml(launch.name), launch.granted, (checked) => {
          mutate(() => post(`/api/connectors/${view.id}/launch`, { launch_id: launch.launch_id, granted: checked }));
        }, { detail: `<span class="chip chip-provider-${escapeHtml(launch.agent)}">${escapeHtml(agent)}</span>` }));
      }

      $("btn-connector-enabled").textContent = view.enabled ? "Disable connector" : "Enable connector";
      removeArmed = false;
      $("btn-connector-remove").textContent = "Remove connector…";
    }

    function renderAuth(view, mode, oauth) {
      const select = $("select-connector-auth");
      if (document.activeElement !== select) select.value = mode;
      $("btn-connector-auth-apply").hidden = select.value === mode;
      $("form-connector-token").hidden = mode !== "bearer";
      $("connector-oauth").hidden = mode !== "oauth";
      if (mode !== "oauth") return;
      const who = oauth?.identity;
      $("connector-oauth-account").textContent = who ? (who.name && who.email ? `${who.name} (${who.email})` : who.email || who.name || who.subject) : "Account not reported";
      $("connector-oauth-since").textContent = oauth?.state === "connected" ? `Since ${new Date(oauth.connectedSince).toLocaleString()}`
        : oauth?.state === "reconnect_required" ? "Expired or revoked. Sign in again." : "Not signed in";
      $("connector-oauth-issuer").textContent = oauth?.issuer ? new URL(oauth.issuer).host : "—";
      const kinds = { dcr: "Registered automatically", cimd: "Client metadata document", preregistered: "Registered client", manual: "Registered client" };
      $("connector-oauth-registration").textContent = oauth?.registration ? kinds[oauth.registration] ?? oauth.registration : "—";
      const signedIn = oauth?.state === "connected" || oauth?.state === "reconnect_required";
      const button = $("btn-connector-signin");
      button.textContent = pendingSignIn ? "Continue to provider" : signedIn ? "Sign in again" : "Sign in";
      $("connector-signin-hint").textContent = signedIn
        ? "Your current sign-in keeps working until the new one completes; cancelling changes nothing. Completing it clears this server’s tool approvals, so choose its tools again afterwards."
        : "You approve access on the provider’s page, then come back here.";
      $("btn-connector-disconnect").hidden = !signedIn;
      if (!disconnectArmed) $("btn-connector-disconnect").textContent = "Disconnect account…";
      const notice = $("connector-oauth-notice");
      notice.hidden = !pendingSignIn?.notice;
      notice.textContent = pendingSignIn?.notice ?? "";
      const problem = $("connector-signin-error");
      problem.hidden = !signInError;
      problem.textContent = signInError
        ? (signInError.code === "registered_client_required" && oauthUrls?.callback_url
          ? `${signInError.message} Register this redirect URI with the provider: ${oauthUrls.callback_url}` : signInError.message)
        : "";
      $("connector-callback-url").textContent = oauthUrls?.callback_url ?? "";
      $("connector-cimd-url").textContent = oauthUrls?.client_metadata_url ?? "";
      const client = view.oauth_client;
      $("connector-client-state").textContent = client
        ? `Saved client ${client.client_id}${client.secret_set ? " with a secret" : ""}${client.issuer ? `, for ${client.issuer}` : ", issuer pinned at first sign-in"}.`
        : "No registered client saved.";
      if (document.activeElement !== $("input-connector-client-id")) $("input-connector-client-id").value = client?.client_id ?? "";
      if (document.activeElement !== $("input-connector-client-issuer")) $("input-connector-client-issuer").value = client?.issuer ?? "";
      $("btn-connector-client-remove").hidden = !client;
    }

    async function loadAudit() {
      const wrap = $("connector-audit");
      if (!current) return;
      const id = current.id;
      try {
        const { audit } = await api(`/api/connectors/${id}`);
        if (current?.id !== id) return;
        wrap.replaceChildren();
        if (!audit.length) { wrap.innerHTML = '<p class="hint connector-empty-hint">No calls yet.</p>'; return; }
        for (const entry of audit.slice(0, 10)) {
          const row = document.createElement("div");
          row.className = "proj-row connector-audit-row";
          row.innerHTML = `<div><code>${escapeHtml(entry.tool)}</code><div class="pick-path">${escapeHtml(entry.session_name || "unknown session")} · ${agoStr(entry.at)}</div></div><span class="connector-outcome" data-outcome="${escapeHtml(entry.outcome)}">${escapeHtml(OUTCOMES[entry.outcome] ?? entry.outcome)}</span>`;
          wrap.append(row);
        }
      } catch { if (current?.id === id) wrap.innerHTML = '<p class="hint connector-empty-hint">Recent calls are unavailable.</p>'; }
    }

    /** Returns whether its result was applied (nothing newer started meanwhile). */
    async function load({ quiet = false } = {}) {
      const mine = ++generation;
      let data;
      try { data = await api("/api/connectors"); } catch (error) { if (quiet) console.warn("Settings search: connectors didn't load:", error.message); else if (mine === generation) showToast(error.message); return false; }
      if (mine !== generation) return false;
      connectors = data.connectors;
      oauthUrls = data.oauth ?? null;
      if (current) current = connectors.find(view => view.id === current.id) ?? null;
      renderList();
      if (current) { renderDetail(); loadAudit(); }
      return true;
    }

    function openDetail(view) {
      generation++;
      current = view;
      pendingSignIn = null;
      signInError = null;
      disconnectArmed = false;
      $("input-connector-client-secret").value = "";
      $("input-connector-token").value = "";
      headersFor = null; localFor = null;
      renderDetail();
      if (view.transport === "stdio" && secretNames === null) loadSecretNames().then(() => { if (current?.id === view.id) { localFor = null; renderDetail(); } });
      loadAudit();
      openSheet("sheet-connector");
    }

    $("form-connector-add").addEventListener("submit", async (event) => {
      event.preventDefault();
      const local = $("select-connector-transport").value === "stdio";
      let body;
      if (local) {
        body = { name: $("input-connector-name").value, transport: "stdio", command: $("input-connector-command").value.trim(),
          args: argLines($("input-connector-args").value), env_secrets: [...addSecrets], cwd: $("input-connector-cwd").value.trim() };
      } else {
        body = { name: $("input-connector-name").value, url: $("input-connector-url").value.trim() };
        const token = $("input-connector-new-token").value.trim();
        if (token) body.token = token;
        const headers = readHeaders($("connector-add-headers"));
        if (headers.length) body.headers = headers;
      }
      const result = await mutate(async () => {
        const created = await api("/api/connectors", { method: "POST", body: JSON.stringify(body) });
        return post(`/api/connectors/${created.connector.id}/check`);
      });
      if (!result) return;
      for (const id of ["input-connector-name", "input-connector-url", "input-connector-new-token", "input-connector-command", "input-connector-args", "input-connector-cwd"]) $(id).value = "";
      $("connector-add-headers").replaceChildren();
      addSecrets.clear();
      // Open the new connector only if the list is still showing and nothing navigated meanwhile.
      if (await load() && !$("sheet-connectors").hidden) openDetail(result.connector);
    });
    $("select-connector-transport").addEventListener("change", showTransport);
    $("btn-connector-add-header").addEventListener("click", () => headerRow($("connector-add-headers")));
    $("btn-connector-header-add").addEventListener("click", () => headerRow($("connector-headers")));
    $("form-connector-headers").addEventListener("submit", (event) => {
      event.preventDefault();
      if (!current) return;
      const id = current.id;
      const headers = readHeaders($("connector-headers"));
      mutate(async () => {
        await post(`/api/connectors/${id}/headers`, { headers });
        return post(`/api/connectors/${id}/check`);
      }).then(result => { if (result) { headersFor = null; renderDetail(); } });
    });
    $("form-connector-local").addEventListener("submit", (event) => {
      event.preventDefault();
      if (!current) return;
      const id = current.id;
      const body = { command: $("input-connector-local-command").value.trim(), args: argLines($("input-connector-local-args").value),
        env_secrets: [...localSecrets], cwd: $("input-connector-local-cwd").value.trim() };
      mutate(async () => {
        await post(`/api/connectors/${id}/local`, body);
        return post(`/api/connectors/${id}/check`);
      }).then(result => { if (result) showToast("Command saved. Tool grants were removed; choose its tools again."); });
    });
    $("form-connector-token").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = $("input-connector-token");
      const token = input.value.trim();
      if (!token || !current) return;
      const id = current.id;
      mutate(async () => {
        await post(`/api/connectors/${id}/credential`, { token });
        return post(`/api/connectors/${id}/check`);
      }).then(result => { if (result) input.value = ""; });
    });
    $("select-connector-auth").addEventListener("change", () => {
      if (current) $("btn-connector-auth-apply").hidden = $("select-connector-auth").value === (current.auth?.mode ?? "none");
    });
    $("btn-connector-auth-apply").addEventListener("click", () => {
      if (!current) return;
      const mode = $("select-connector-auth").value;
      signInError = null;
      mutate(() => post(`/api/connectors/${current.id}/auth`, { mode }))
        .then(result => { if (result) showToast("Authentication changed. The saved token or sign-in and tool approvals were cleared."); });
    });
    $("btn-connector-signin").addEventListener("click", async () => {
      if (!current) return;
      // A notice (e.g. client metadata not reachable) was shown: continue only on a second, deliberate click.
      if (pendingSignIn) { const url = pendingSignIn.url; pendingSignIn = null; location.assign(url); return; }
      signInError = null;
      const result = await mutate(() => post(`/api/connectors/${current.id}/oauth/start`), {
        // Persistent and inline, right under the button; a toast would vanish before it was read.
        onError: (error) => {
          signInError = { message: error.message, code: error.code };
          if (error.code === "registered_client_required") {
            $("connector-registered-client").open = true;
            // After load() re-renders (which skips a focused field), the next step is ready to type.
            setTimeout(() => $("input-connector-client-id").focus(), 0);
          }
          return true;
        },
      });
      if (!result?.authorization_url) return;
      if (result.notice) { pendingSignIn = { url: result.authorization_url, notice: result.notice }; renderDetail(); return; }
      location.assign(result.authorization_url);
    });
    $("btn-connector-disconnect").addEventListener("click", async () => {
      if (!current || busy) return;
      if (!disconnectArmed) { disconnectArmed = true; $("btn-connector-disconnect").textContent = "Confirm disconnect"; return; }
      disconnectArmed = false;
      const result = await mutate(() => post(`/api/connectors/${current.id}/oauth/disconnect`));
      if (!result) return;
      const messages = {
        revoked: "Disconnected. The provider revoked the sign-in.",
        unsupported: "Disconnected here. This provider has no revocation endpoint; remove access in its settings if needed.",
        failed: "Disconnected here, but the provider did not confirm revocation. Remove access in its settings.",
        none: "Disconnected.",
      };
      showToast(messages[result.revocation] ?? "Disconnected.");
    });
    $("form-connector-client").addEventListener("submit", (event) => {
      event.preventDefault();
      if (!current) return;
      const body = { client_id: $("input-connector-client-id").value.trim() };
      if (!body.client_id) { showToast("Enter the client ID, or use Remove client."); return; }
      const secret = $("input-connector-client-secret").value.trim();
      const issuer = $("input-connector-client-issuer").value.trim();
      if (secret) body.client_secret = secret;
      if (issuer) body.issuer = issuer;
      signInError = null;
      mutate(() => post(`/api/connectors/${current.id}/oauth-client`, body))
        .then(result => { if (result) { $("input-connector-client-secret").value = ""; showToast("Client saved. Sign in to use it."); } });
    });
    $("btn-connector-client-remove").addEventListener("click", () => {
      if (!current) return;
      signInError = null;
      mutate(() => post(`/api/connectors/${current.id}/oauth-client`, { client_id: null }));
    });

    $("btn-connector-token-remove").addEventListener("click", () => {
      if (current) mutate(() => post(`/api/connectors/${current.id}/credential`, { token: null }));
    });
    $("form-connector-edit").addEventListener("submit", (event) => {
      event.preventDefault();
      if (!current) return;
      const before = current;
      const name = $("input-connector-rename").value;
      const url = $("input-connector-edit-url").value.trim();
      const urlChanged = url !== (before.url ?? "");
      mutate(async () => {
        let result = name !== before.name ? await post(`/api/connectors/${before.id}/name`, { name }) : { connector: before };
        if (urlChanged) result = await post(`/api/connectors/${before.id}/url`, { url });
        return result;
      }).then(result => { if (result && urlChanged) showToast("URL changed. The token and tool grants were removed."); });
    });
    $("btn-connector-check").addEventListener("click", () => {
      if (current) mutate(() => post(`/api/connectors/${current.id}/check`));
    });
    $("btn-connector-enabled").addEventListener("click", () => {
      if (current) mutate(() => post(`/api/connectors/${current.id}/enabled`, { enabled: !current.enabled }));
    });
    $("btn-connector-remove").addEventListener("click", async () => {
      if (!current || busy) return;
      if (!removeArmed) { removeArmed = true; $("btn-connector-remove").textContent = "Confirm remove"; return; }
      const id = current.id;
      const done = await mutate(async () => { await api(`/api/connectors/${id}`, { method: "DELETE" }); return { removed: true }; });
      if (!done) return;
      showToast("Connector removed");
      document.querySelector("#sheet-connector .sheet-back")?.click();
    });

    // Token fields never keep a value once their sheet closes (Escape, Close, Back or the scrim).
    // Leaving a sheet also invalidates responses still in flight for what it showed.
    for (const [sheet, inputs] of [["sheet-connector", ["input-connector-token", "input-connector-client-secret"]], ["sheet-connectors", ["input-connector-new-token"]]]) {
      new MutationObserver(() => {
        if (!$(sheet).hidden) return;
        for (const id of inputs) $(id).value = "";
        // Header value fields are write-only too: drop the rows, they are rebuilt from saved names.
        $(sheet === "sheet-connector" ? "connector-headers" : "connector-add-headers").replaceChildren();
        headersFor = null;
        generation++;
        if (sheet === "sheet-connector" && !$("sheet-connectors").hidden) load();
      }).observe($(sheet), { attributes: true, attributeFilter: ["hidden"] });
    }

    return {
      /** Opens one connector's details (e.g. returning from sign-in), with the list behind it for Back. */
      async openConnector(id) {
        const loading = this.open();
        const mine = generation;
        // However long the list takes; but only if that load was applied and nothing navigated since.
        if (!(await loading) || mine !== generation) return;
        const view = connectors.find(v => v.id === id);
        if (view) openDetail(view);
      },
      /** Renders the list behind closed sheets, for settings search. */
      preload() {
        if ($("sheet-connectors").hidden && $("sheet-connector").hidden) return load({ quiet: true });
      },
      /** Opens the list; resolves true when its load was applied. */
      open() {
        generation++;
        current = null;
        $("input-connector-new-token").value = "";
        $("connector-list").replaceChildren();
        $("connector-add-headers").replaceChildren();
        secretNames = null;
        loadSecretNames().then(() => { if ($("select-connector-transport").value === "stdio") showTransport(); });
        showTransport();
        const loading = load();
        openSheet("sheet-connectors");
        return loading;
      },
    };
  };
})();
