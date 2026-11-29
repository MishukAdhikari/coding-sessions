/**
 * `coding-sessions connector provision|remove|list`, run by the root wrapper as the instance's
 * service account with its environment (the connector key lives there). The bearer token is read
 * as one line from standard input and never echoed, logged or put in argv.
 */
import { ConnectorError, type Connectors } from "./connectors";
import { listConnectors, parseProviders, provisionConnector, removeConnector, type ProvisionResult } from "./connector-provision";

export interface ConnectorCliDeps {
  connectors: Connectors;
  stdin(): Promise<string>;
  out(line: string): void;
  err(line: string): void;
}

const USAGE = [
  "usage: coding-sessions connector provision --name NAME --url URL --token-stdin [--providers all|claude,codex,command-code] [--json]",
  "       coding-sessions connector remove --name NAME [--json]",
  "       coding-sessions connector list [--json]",
].join("\n");

class UsageError extends Error {}

function parse(args: string[]) {
  const [command, ...rest] = args;
  const flags: Record<string, string | true> = {};
  const valued = new Set(["--name", "--url", "--providers"]);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (valued.has(arg)) {
      const value = rest[++i];
      if (value === undefined) throw new UsageError(`${arg} needs a value.\n${USAGE}`);
      flags[arg] = value;
    } else if (arg === "--json" || arg === "--token-stdin") flags[arg] = true;
    else throw new UsageError(`unknown option: ${arg}\n${USAGE}`);
  }
  const text = (name: string) => typeof flags[name] === "string" ? flags[name] as string : undefined;
  return { command, json: flags["--json"] === true, tokenStdin: flags["--token-stdin"] === true, name: text("--name"), url: text("--url"), providers: text("--providers") };
}

/** One line from standard input: a single trailing newline is dropped; an empty value or a second line is refused. */
function oneLine(input: string): string {
  const value = input.replace(/\r?\n$/, "");
  if (/[\r\n]/.test(value)) throw new ConnectorError("invalid_request", "The token must be a single line on standard input.");
  if (!value.trim()) throw new ConnectorError("invalid_request", "No token was given on standard input.");
  return value;
}

function summary(result: ProvisionResult): string {
  const head = `${result.created ? "Added" : "Updated"} connector "${result.name}" (${result.id}) at ${result.url}.`;
  if (result.check_error) return `${head}\nThe connection check failed (${result.check_error}); it is saved but nothing was granted. Fix it and run provision again.`;
  return `${head}\nConnected: ${result.tools_granted} of ${result.tools_offered} tools granted to new ${result.providers.join(", ") || "no"} sessions.`;
}

export async function runConnectorCli(args: string[], deps: ConnectorCliDeps): Promise<number> {
  let json = args.includes("--json");
  const fail = (message: string, code = 1) => {
    if (json) deps.out(JSON.stringify({ ok: false, error: message }));
    else deps.err(message);
    return code;
  };
  try {
    const options = parse(args);
    json = options.json;
    if (options.command === "provision") {
      if (!options.name) throw new UsageError(`--name is required.\n${USAGE}`);
      if (!options.url) throw new UsageError(`--url is required.\n${USAGE}`);
      if (!options.tokenStdin) throw new UsageError(`--token-stdin is required: the token is read from standard input, never from the command line.\n${USAGE}`);
      const providers = parseProviders(options.providers);
      let token = oneLine(await deps.stdin());
      let result: ProvisionResult;
      try { result = await provisionConnector(deps.connectors, { name: options.name, url: options.url, token, providers }, "root-cli"); }
      finally { token = ""; }
      deps.out(json ? JSON.stringify(result) : summary(result));
      return 0;
    }
    if (options.command === "remove") {
      if (!options.name) throw new UsageError(`--name is required.\n${USAGE}`);
      const result = removeConnector(deps.connectors, options.name);
      deps.out(json ? JSON.stringify(result) : result.removed ? `Removed connector "${options.name}".` : `No connector is named "${options.name}".`);
      return 0;
    }
    if (options.command === "list") {
      const result = listConnectors(deps.connectors);
      if (json) deps.out(JSON.stringify(result));
      else if (!result.connectors.length) deps.out("No connectors.");
      else for (const c of result.connectors) {
        deps.out(`${c.name}\t${c.url ?? "(local command)"}\t${c.auth_mode}\t${c.enabled ? "enabled" : "disabled"}\t${c.tools_granted} tools\t${c.providers.join(",") || "-"}`);
      }
      return 0;
    }
    throw new UsageError(USAGE);
  } catch (error) {
    if (error instanceof UsageError) return fail(error.message, 2);
    return fail(error instanceof Error ? error.message : String(error));
  }
}

if (import.meta.main) {
  const { connectors } = await import("./communicator-runtime");
  const code = await runConnectorCli(process.argv.slice(2), {
    connectors,
    stdin: () => Bun.stdin.text(),
    out: line => console.log(line),
    err: line => console.error(line),
  });
  connectors.shutdown();
  process.exit(code);
}
