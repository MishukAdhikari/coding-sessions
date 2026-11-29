import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyDatabaseSchema } from "./db-schema";
import { createSecretCodec } from "./secrets";
import { Connectors, PROVIDERS } from "./connectors";
import { listConnectors, parseProviders, provisionConnector, removeConnector } from "./connector-provision";
import { runConnectorCli } from "./connector-cli";

const TOKEN = "provision_tok_CANARY_0a1b2c3d4e5f";
const SECOND = "provision_tok_SECOND_6f5e4d3c2b1a";
const LOOPBACK = { CS_CONNECTOR_ALLOW_LOOPBACK: "1" };
const schema = { type: "object", properties: {}, additionalProperties: false };
const tool = (name: string) => ({ name, description: name, inputSchema: schema });

interface Mock { url: string; accept: Set<string>; tools: Array<Record<string, unknown>>; calls: string[] }
const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

/** A minimal Streamable HTTP MCP server that accepts only the tokens in `accept`. */
function upstream(): Mock {
  const mock: Mock = { url: "", accept: new Set([TOKEN]), tools: [tool("list_items"), tool("get_status")], calls: [] };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const auth = req.headers.get("authorization") ?? "";
      if (![...mock.accept].some(token => auth === `Bearer ${token}`)) return new Response("unauthorized", { status: 401 });
      const msg = await req.json() as any;
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result });
      if (msg.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "1" } });
      if (msg.method === "tools/list") return reply({ tools: mock.tools });
      if (msg.method === "tools/call") { mock.calls.push(msg.params.name); return reply({ content: [{ type: "text", text: `ok ${msg.params.name}` }] }); }
      return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "nope" } });
    },
  });
  stops.push(() => server.stop(true));
  mock.url = `http://127.0.0.1:${server.port}/mcp`;
  return mock;
}

function registry(database: Database, key: Uint8Array) {
  return new Connectors({ database, codec: () => createSecretCodec(key), env: LOOPBACK, isLive: async () => true });
}
function fixture() {
  const database = new Database(":memory:");
  applyDatabaseSchema(database);
  const key = randomBytes(32);
  return { database, connectors: registry(database, key) };
}
const all = [...PROVIDERS];

test("provision adds a bearer connector, tests it and grants every exposable tool to the given providers", async () => {
  const mock = upstream();
  const { connectors, database } = fixture();
  const result = await provisionConnector(connectors, { name: "Platform", url: mock.url, token: TOKEN, providers: all }, "root-cli");
  expect(result).toMatchObject({ ok: true, name: "Platform", created: true, url: mock.url, tools_offered: 2, tools_granted: 2, providers: [...all].sort() });
  expect(result.check_error).toBeUndefined();
  const view = connectors.view(result.id);
  expect(view.state).toBe("connected");
  expect(view.auth.mode).toBe("bearer");
  expect(view.granted_tools).toEqual(["get_status", "list_items"]);
  const audit = connectors.audit(result.id) as Array<{ session_name: string; tool: string; outcome: string }>;
  expect(audit[0]).toMatchObject({ session_name: "root-cli", tool: "connector added", outcome: "configured" });
  expect(JSON.stringify(database.query("SELECT * FROM connector_audit").all())).not.toContain(TOKEN);
});

test("provision is idempotent by name: a new URL or token updates the same connector and re-enables it", async () => {
  const mock = upstream();
  const other = upstream();
  const { connectors } = fixture();
  const first = await provisionConnector(connectors, { name: "Platform", url: mock.url, token: TOKEN, providers: ["claude"] }, "root-cli");
  connectors.setEnabled(first.id, false);

  mock.accept = new Set([SECOND]);
  const rekeyed = await provisionConnector(connectors, { name: "  platform ", url: mock.url, token: SECOND, providers: ["claude", "codex"] }, "root-cli");
  expect(rekeyed).toMatchObject({ id: first.id, created: false, tools_granted: 2, providers: ["claude", "codex"] });
  expect(connectors.view(first.id).enabled).toBe(true);
  expect(connectors.list().length).toBe(1);

  other.accept = new Set([SECOND]);
  other.tools = [tool("deploy")];
  const moved = await provisionConnector(connectors, { name: "Platform", url: other.url, token: SECOND, providers: ["codex"] }, "root-cli");
  expect(moved).toMatchObject({ id: first.id, created: false, url: other.url, tools_offered: 1, tools_granted: 1, providers: ["codex"] });
  expect(connectors.view(first.id).granted_tools).toEqual(["deploy"]);
  expect((connectors.audit(first.id) as Array<{ tool: string }>).map(entry => entry.tool)).toEqual(["connector updated", "connector updated", "connector added"]);
});

test("a failed check keeps the connector with check_error and grants nothing", async () => {
  const mock = upstream();
  mock.accept = new Set(["something-else"]);
  const { connectors } = fixture();
  const result = await provisionConnector(connectors, { name: "Platform", url: mock.url, token: TOKEN, providers: all }, "root-cli");
  expect(result).toMatchObject({ ok: true, created: true, tools_offered: 0, tools_granted: 0, providers: [] });
  expect(result.check_error).toContain("rejected");
  expect(connectors.view(result.id).state).toBe("auth_failed");

  const gone = upstream(); gone.accept = new Set([TOKEN]);
  const url = gone.url; for (const stop of stops.splice(0)) stop();
  const unreachable = await provisionConnector(connectors, { name: "Elsewhere", url, token: TOKEN, providers: all }, "root-cli");
  expect(unreachable).toMatchObject({ ok: true, tools_granted: 0, providers: [] });
  expect(unreachable.check_error).toBeTruthy();
  expect(connectors.list().length).toBe(2);
});

test("only tools with an exposable agent-facing name are granted", async () => {
  const mock = upstream();
  // "a.b" gets the alias platform__a_b_<hash>; a tool literally named a_b_<hash> collides with it.
  const alias = `a_b_${createHash("sha256").update("a.b").digest("hex").slice(0, 8)}`;
  mock.tools = [tool("list_items"), tool("a.b"), tool(alias)];
  const { connectors } = fixture();
  const result = await provisionConnector(connectors, { name: "Platform", url: mock.url, token: TOKEN, providers: all }, "root-cli");
  expect(result).toMatchObject({ tools_offered: 3, tools_granted: 1 });
  expect(connectors.view(result.id).granted_tools).toEqual(["list_items"]);
});

test("providers parse as all or a subset; anything else is refused", () => {
  expect(parseProviders("all")).toEqual(all);
  expect(parseProviders(undefined)).toEqual(all);
  expect(parseProviders("claude,codex")).toEqual(["claude", "codex"]);
  expect(parseProviders("command-code, claude")).toEqual(["command-code", "claude"]);
  expect(() => parseProviders("claude,gpt")).toThrow(/--providers/);
  expect(() => parseProviders(",")).toThrow(/--providers/);
});

test("remove deletes by name; list never shows a credential", async () => {
  const mock = upstream();
  const { connectors } = fixture();
  const { id } = await provisionConnector(connectors, { name: "Platform", url: mock.url, token: TOKEN, providers: ["codex"] }, "root-cli");
  const listed = listConnectors(connectors);
  expect(listed).toEqual({ ok: true, connectors: [{ id, name: "Platform", url: mock.url, auth_mode: "bearer", enabled: true, tools_granted: 2, providers: ["codex"] }] });
  expect(JSON.stringify(listed)).not.toContain(TOKEN);
  expect(JSON.stringify(listed)).not.toContain("cs:secret");
  expect(removeConnector(connectors, "platform")).toEqual({ ok: true, removed: true });
  expect(removeConnector(connectors, "Platform")).toEqual({ ok: true, removed: false });
  expect(connectors.list()).toEqual([]);
});

test("the command reads the token from stdin and never prints it; real failures exit non-zero", async () => {
  const mock = upstream();
  const { connectors } = fixture();
  const run = async (args: string[], stdin = "") => {
    const out: string[] = []; const err: string[] = [];
    const code = await runConnectorCli(args, { connectors, stdin: async () => stdin, out: line => out.push(line), err: line => err.push(line) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const added = await run(["provision", "--name", "Platform", "--url", mock.url, "--token-stdin", "--json"], `${TOKEN}\n`);
  expect(added.code).toBe(0);
  expect(JSON.parse(added.out)).toMatchObject({ ok: true, created: true, tools_granted: 2 });
  const human = await run(["provision", "--name", "Platform", "--url", mock.url, "--token-stdin", "--providers", "claude"], `${TOKEN}\n`);
  expect(human.code).toBe(0);
  expect(human.out).toContain("Platform");
  mock.accept = new Set();
  const failing = await run(["provision", "--name", "Platform", "--url", mock.url, "--token-stdin", "--json"], `${TOKEN}\n`);
  expect(failing.code).toBe(0);
  expect(JSON.parse(failing.out).check_error).toBeTruthy();
  for (const result of [added, human, failing]) expect(result.out + result.err).not.toContain(TOKEN);

  const empty = await run(["provision", "--name", "Platform", "--url", mock.url, "--token-stdin", "--json"], "\n");
  expect(empty.code).not.toBe(0);
  expect(JSON.parse(empty.out)).toMatchObject({ ok: false });
  const noStdin = await run(["provision", "--name", "Platform", "--url", mock.url, "--json"], TOKEN);
  expect(noStdin.code).not.toBe(0);
  const twoLines = await run(["provision", "--name", "Platform", "--url", mock.url, "--token-stdin", "--json"], `${TOKEN}\nmore\n`);
  expect(twoLines.code).not.toBe(0);
  expect(twoLines.out).not.toContain(TOKEN);
  const badUrl = await run(["provision", "--name", "Other", "--url", "ftp://example.com", "--token-stdin", "--json"], `${TOKEN}\n`);
  expect(badUrl.code).not.toBe(0);
  expect(JSON.parse(badUrl.out)).toMatchObject({ ok: false });
  expect(badUrl.out).not.toContain(TOKEN);

  const listed = await run(["list", "--json"]);
  expect(JSON.parse(listed.out).connectors.length).toBe(1);
  expect(listed.out).not.toContain(TOKEN);
  expect(JSON.parse((await run(["remove", "--name", "Platform", "--json"])).out)).toEqual({ ok: true, removed: true });
  expect(JSON.parse((await run(["remove", "--name", "Platform", "--json"])).out)).toEqual({ ok: true, removed: false });
});

test("the running server uses a connector added, re-keyed or re-granted from the command line without a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cs-provision-"));
  stops.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "cs.sqlite");
  const key = randomBytes(32);
  const serverDb = new Database(path, { create: true });
  applyDatabaseSchema(serverDb);
  const server = registry(serverDb, key);
  const cliDb = new Database(path);
  const cli = registry(cliDb, key);
  stops.push(() => { serverDb.close(); cliDb.close(); });
  const launch = () => {
    const launchId = randomUUID();
    serverDb.query("INSERT INTO launches (screen,name,project_path,created_at,provider,launch_id,phase) VALUES (?,?,?,?,?,?,'ready')").run(`cs-${launchId.slice(0, 8)}`, "work", "/srv/demo", 1, "codex", launchId);
    return server.prepare(launchId)!;
  };

  const mock = upstream();
  await provisionConnector(cli, { name: "Platform", url: mock.url, token: TOKEN, providers: all }, "root-cli");
  const token = launch();
  expect((await server.tools(token)).map(entry => entry.name).sort()).toEqual(["platform__get_status", "platform__list_items"]);
  expect((await server.call(token, "platform__list_items", {})).content).toEqual([{ type: "text", text: "ok list_items" }]);

  // A new token: the server's cached client was made for the old one.
  mock.accept = new Set([SECOND]);
  await provisionConnector(cli, { name: "Platform", url: mock.url, token: SECOND, providers: all }, "root-cli");
  expect((await server.call(token, "platform__get_status", {})).content).toEqual([{ type: "text", text: "ok get_status" }]);

  // New tools offered and granted from the command line reach the same session.
  mock.tools = [...mock.tools, tool("deploy")];
  await provisionConnector(cli, { name: "Platform", url: mock.url, token: SECOND, providers: all }, "root-cli");
  expect((await server.tools(token)).map(entry => entry.name)).toContain("platform__deploy");
  expect((await server.call(token, "platform__deploy", {})).content).toEqual([{ type: "text", text: "ok deploy" }]);

  // A second connector added while the server runs reaches new sessions.
  const other = upstream();
  await provisionConnector(cli, { name: "Second", url: other.url, token: TOKEN, providers: ["codex"] }, "root-cli");
  const next = launch();
  expect((await server.tools(next)).map(entry => entry.name)).toContain("second__list_items");
  expect((await server.call(next, "second__list_items", {})).content).toEqual([{ type: "text", text: "ok list_items" }]);
  expect(mock.calls).toEqual(["list_items", "get_status", "deploy"]);
});
