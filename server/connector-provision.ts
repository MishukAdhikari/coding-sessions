/**
 * Root command-line management of remote connectors (`coding-sessions connector ...`): add or
 * update a bearer-token connector by name, grant it to every agent, list and remove. Runs in its
 * own process beside the app server; the server reads every change from the database on its next
 * request (see Connectors.client), so nothing is restarted.
 */
import { ConnectorError, PROVIDERS, type ConnectorView, type Connectors, type Provider } from "./connectors";

export type ProvisionVia = "root-cli";

export interface ProvisionInput { name: string; url: string; token: string; providers: Provider[] }
export interface ProvisionResult {
  ok: true; id: string; name: string; created: boolean; url: string | null;
  tools_offered: number; tools_granted: number; providers: Provider[]; check_error?: string;
}
export interface ListedConnector {
  id: string; name: string; url: string | null; auth_mode: string; enabled: boolean; tools_granted: number; providers: Provider[];
}

const normalized = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The connector a display name refers to: its name, or failing that its tool prefix. */
export function findByName(connectors: Connectors, name: string): ConnectorView | null {
  const all = connectors.list();
  const wanted = normalized(name);
  const byName = all.filter(view => normalized(view.name) === wanted);
  if (byName.length > 1) throw new ConnectorError("invalid_request", `More than one connector is named "${name.trim()}"; rename one in Settings first.`);
  return byName[0] ?? all.find(view => view.namespace === wanted) ?? null;
}

/** "all", or a comma-separated list of providers. */
export function parseProviders(value: string | undefined): Provider[] {
  if (value === undefined || value.trim() === "all") return [...PROVIDERS];
  const list = value.split(",").map(entry => entry.trim()).filter(Boolean);
  const unknown = list.filter(entry => !PROVIDERS.includes(entry as Provider));
  if (!list.length || unknown.length) throw new ConnectorError("invalid_request", `--providers takes all or a list of ${PROVIDERS.join(", ")}.`);
  return [...new Set(list)] as Provider[];
}

const STATE_TEXT: Record<string, string> = {
  auth_failed: "the server rejected the token", forbidden: "the token lacks permission for this server",
  blocked: "the destination is not allowed", unavailable: "the server could not be reached", not_checked: "the connection was not checked",
  needs_url: "the URL is not usable", disabled: "the connector is disabled",
};

/**
 * Adds the connector, or updates the one with this name (new URL, new token, re-enabled; same id),
 * then tests it. Only a working connection is granted: every offered tool with an agent-facing
 * name, for new sessions of the given providers. A failed test keeps the connector and grants nothing.
 */
export async function provisionConnector(connectors: Connectors, input: ProvisionInput, via: ProvisionVia): Promise<ProvisionResult> {
  if (typeof input.token !== "string" || !input.token.trim()) throw new ConnectorError("invalid_request", "A bearer token is required.");
  if (/[\r\n]/.test(input.token)) throw new ConnectorError("invalid_request", "The token must be one line.");
  const existing = findByName(connectors, input.name);
  if (existing && existing.transport !== "http") throw new ConnectorError("invalid_request", `"${existing.name}" is a local command connector; change it in Settings.`);
  let view: ConnectorView;
  if (!existing) {
    view = await connectors.add({ name: input.name, url: input.url, token: input.token });
  } else {
    const id = existing.id;
    view = await connectors.setUrl(id, input.url);
    if (view.auth.mode !== "bearer") view = connectors.setAuthMode(id, "bearer");
    view = connectors.setCredential(id, input.token);
    if (!view.enabled) view = connectors.setEnabled(id, true);
  }
  const id = view.id;
  connectors.recordChange(id, existing ? "updated" : "added", via);
  view = await connectors.check(id);
  let checkError: string | undefined;
  if (view.state === "connected") {
    const exposable = view.tools.filter(tool => tool.offered && tool.exposed).map(tool => tool.name);
    connectors.setTools(id, exposable);
    view = connectors.setDefaultProviders(id, input.providers);
  } else {
    checkError = view.check_detail ? `${STATE_TEXT[view.state] ?? view.state}: ${view.check_detail}` : STATE_TEXT[view.state] ?? view.state;
  }
  return {
    ok: true, id, name: view.name, created: !existing, url: view.url,
    tools_offered: view.tools.filter(tool => tool.offered).length, tools_granted: view.granted_tools.length,
    providers: view.default_providers, ...(checkError ? { check_error: checkError } : {}),
  };
}

export function removeConnector(connectors: Connectors, name: string): { ok: true; removed: boolean } {
  const existing = findByName(connectors, name);
  if (existing) connectors.remove(existing.id);
  return { ok: true, removed: !!existing };
}

/** Never a credential: only whether each connector is set up and what it grants. */
export function listConnectors(connectors: Connectors): { ok: true; connectors: ListedConnector[] } {
  return {
    ok: true,
    connectors: connectors.list().map(view => ({
      id: view.id, name: view.name, url: view.url, auth_mode: view.auth.mode, enabled: view.enabled,
      tools_granted: view.granted_tools.length, providers: view.default_providers,
    })),
  };
}
