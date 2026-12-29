/**
 * Official MCP registry search.
 * `GET /v0.1/servers` matches the server name, not the description.
 * The install string is the first streamable HTTP or SSE remote, otherwise
 * the first package command. Adopt that string as `input`, so each copy
 * keeps its own login.
 */

const REGISTRY_SERVERS = "https://registry.modelcontextprotocol.io/v0.1/servers";

export type RegistryServer = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly install: string;
};

export type RegistryFetch = (url: URL, init?: RequestInit) => Promise<Response>;

export type RegistrySearchOptions = {
  readonly limit?: number;
  readonly signal?: AbortSignal;
  readonly fetch?: RegistryFetch;
};

/** Latest official-registry rows whose name contains `query`. An empty query matches nothing. */
export async function searchOfficialRegistry(
  query: string,
  options: RegistrySearchOptions = {},
): Promise<RegistryServer[]> {
  const search = query.trim();
  if (search === "") return [];
  const rawLimit = options.limit;
  const limit =
    rawLimit === undefined || !Number.isInteger(rawLimit) ? 15 : rawLimit < 1 ? 1 : rawLimit > 20 ? 20 : rawLimit;
  const url = new URL(REGISTRY_SERVERS);
  url.searchParams.set("search", search);
  url.searchParams.set("version", "latest");
  url.searchParams.set("limit", String(limit));
  const timeout = AbortSignal.timeout(15_000);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const load = options.fetch ?? fetch;
  let response: Response;
  try {
    response = await load(url, { signal, headers: { accept: "application/json" } });
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
    throw new Error("The registry didn’t answer.");
  }
  if (!response.ok) throw new Error(`The registry didn’t answer (${response.status}).`);
  let body: unknown;
  try {
    body = JSON.parse(await response.text());
  } catch {
    throw new Error("The registry didn’t answer.");
  }
  return serversFromRegistry(body);
}

/** Rows from one registry payload. A row without a name is skipped. */
export function serversFromRegistry(body: unknown): RegistryServer[] {
  const servers = field(body, "servers");
  if (!Array.isArray(servers)) return [];
  const hits: RegistryServer[] = [];
  for (const row of servers) {
    const wrapped = field(row, "server");
    const server = wrapped === undefined ? row : wrapped;
    const name = text(field(server, "name"));
    if (name === "") continue;
    const rawTitle = text(field(server, "title"));
    let title = rawTitle;
    if (title === "") {
      const slash = name.lastIndexOf("/");
      const leaf = (slash !== -1 ? name.slice(slash + 1) : name).trim();
      title = leaf === "" ? name : leaf;
    }
    const description = text(field(server, "description")).replaceAll(/\s+/g, " ");
    hits.push({
      name,
      title,
      description,
      install: installOf(server),
    });
  }
  return hits;
}

function installOf(server: unknown): string {
  const remote = remoteInstall(field(server, "remotes"));
  if (remote !== "") return remote;
  const packages = field(server, "packages");
  if (!Array.isArray(packages)) return "";
  for (const pkg of packages) {
    const command = packageInstall(pkg);
    if (command !== "") return command;
  }
  return "";
}

function remoteInstall(remotes: unknown): string {
  if (!Array.isArray(remotes)) return "";
  let best = "";
  let bestRank = 3;
  for (const remote of remotes) {
    const url = text(field(remote, "url"));
    let isHttp = false;
    try {
      const parsed = new URL(url);
      isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      isHttp = false;
    }
    if (!isHttp) continue;
    const type = text(field(remote, "type"));
    const rank = type === "streamable-http" ? 0 : type === "sse" ? 1 : 2;
    if (rank < bestRank) {
      best = url;
      bestRank = rank;
    }
  }
  return best;
}

function packageInstall(pkg: unknown): string {
  const hint = text(field(pkg, "runtimeHint"));
  let binary = "";
  if (hint === "npx" || hint === "uvx" || hint === "docker" || hint === "dnx") {
    binary = hint;
  } else {
    const type = text(field(pkg, "registryType"));
    switch (type) {
      case "npm": {
        binary = "npx";
        break;
      }
      case "pypi": {
        binary = "uvx";
        break;
      }
      case "oci": {
        binary = "docker";
        break;
      }
      // No default
    }
  }
  const identifier = text(field(pkg, "identifier"));
  if (binary === "" || identifier === "" || /\s/.test(identifier)) return "";
  const version = text(field(pkg, "version"));
  const alreadyPinned =
    binary === "npx" || binary === "uvx" || binary === "dnx"
      ? identifier.endsWith(`@${version}`)
      : binary === "docker"
        ? identifier.endsWith(`:${version}`)
        : true;
  const pinned =
    version === "" || /\s/.test(version) || alreadyPinned
      ? identifier
      : binary === "docker"
        ? `${identifier}:${version}`
        : `${identifier}@${version}`;
  const runtime = argumentTokens(field(pkg, "runtimeArguments"));
  const args = argumentTokens(field(pkg, "packageArguments"));
  if (binary === "docker") {
    const prefix = runtime.length > 0 ? runtime : ["run", "-i", "--rm"];
    return joinCommand("docker", prefix, pinned, args);
  }
  if (binary === "npx") {
    const prefix = runtime.includes("-y") || runtime.includes("--yes") ? runtime : ["-y", ...runtime];
    return joinCommand("npx", prefix, pinned, args);
  }
  return joinCommand(binary, runtime, pinned, args);
}

function argumentTokens(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const tokens: string[] = [];
  for (const item of value) {
    const raw = text(field(item, "value"));
    if (raw === "" || /\s/.test(raw) || raw.includes("{")) continue;
    if (text(field(item, "type")) === "named") {
      const name = text(field(item, "name"));
      if (name === "" || /\s/.test(name)) continue;
      const flag = name.startsWith("-") ? name : `--${name}`;
      tokens.push(flag, raw);
      continue;
    }
    tokens.push(raw);
  }
  return tokens;
}

function joinCommand(binary: string, prefix: readonly string[], pinned: string, args: readonly string[]): string {
  return [binary, ...prefix, pinned, ...args].join(" ");
}

function field(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (!Object.hasOwn(value, key)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
