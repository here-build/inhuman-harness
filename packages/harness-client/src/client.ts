import { controlContract, type ControlContract } from "@inhuman.tools/rpc-control";
import { flowContract, type AnyContractRouter, type FlowContract } from "@inhuman.tools/rpc-core";
import { createRpcClient, type RpcClientOptions } from "@inhuman.tools/rpc-core/client";
import { runtimeContract, type RuntimeContract } from "@inhuman.tools/rpc-runtime";

export type AssetKind = "blobs" | "visuals" | "attachments";

export type HarnessFetch = (request: Request) => Promise<Response>;

export type PlaneClient<TContract extends AnyContractRouter> = ReturnType<typeof createRpcClient<TContract>>;

export interface HarnessClientOptions {
  /**
   * HTTP origin or path prefix of the daemon or relay root, without `/rpc`
   * (e.g. `"http://127.0.0.1:4242"` or `"/m/mac-1"`).
   */
  readonly baseUrl: string | URL;
  /** Optional bearer token automatically injected as `Authorization: Bearer <token>`. */
  readonly token?: string;
  /** Static headers, `Headers`, or async header factory merged with bearer auth. */
  readonly headers?: RpcClientOptions["headers"];
  /** Custom Fetch transport (for example `createUnixSocketFetch` from `@inhuman.tools/harness-client/node`). */
  readonly fetch?: HarnessFetch;
  /** Optional oRPC client interceptors forwarded to every plane client. */
  readonly interceptors?: RpcClientOptions["interceptors"];
}

export interface HarnessClient {
  /** Normalized daemon/relay root URL or path prefix (without trailing slash). */
  readonly baseUrl: string;
  readonly runtime: PlaneClient<RuntimeContract>;
  readonly control: PlaneClient<ControlContract>;
  readonly flow: PlaneClient<FlowContract>;
  /** Attach an additional oRPC contract (such as `localContract`) sharing this client's transport and auth. */
  createPlaneClient<TContract extends AnyContractRouter>(contract: TContract): PlaneClient<TContract>;
  /** Build the HTTP asset URL for a session blob or visual (`.../assets/sessions/{sessionId}/{kind}/{id}`). */
  assetUrl(sessionId: string, kind: AssetKind, id: string): string;
  /** Fetch a session blob or visual with bearer auth and custom headers merged cleanly. */
  fetchAsset(sessionId: string, kind: AssetKind, id: string, init?: RequestInit): Promise<Response>;
}

const ABSOLUTE_URL_SCHEME = /^[a-z][a-z\d+.-]*:\/\//i;

function defaultOrigin(): string {
  const loc = (globalThis as { readonly location?: { readonly origin?: unknown } }).location;
  if (typeof loc?.origin === "string" && /^https?:\/\//i.test(loc.origin)) {
    return loc.origin.replace(/\/+$/, "");
  }
  return "http://localhost";
}

function normalizeBases(baseUrl: string | URL): {
  readonly publicBase: string;
  readonly absoluteBase: string;
} {
  const raw = (baseUrl instanceof URL ? baseUrl.toString() : baseUrl).trim().replace(/\/+$/, "");
  if (ABSOLUTE_URL_SCHEME.test(raw)) {
    return { publicBase: raw, absoluteBase: raw };
  }
  const pathPrefix = raw === "" ? "" : raw.startsWith("/") ? raw : `/${raw}`;
  return {
    publicBase: pathPrefix,
    absoluteBase: `${defaultOrigin()}${pathPrefix}`,
  };
}

type HeaderSource = Exclude<RpcClientOptions["headers"], undefined>;
type HeaderFactory = Extract<HeaderSource, (...args: never[]) => unknown>;
type StaticHeaderValue = Exclude<HeaderSource, HeaderFactory>;

function appendHeaderValues(target: Headers, source: StaticHeaderValue): void {
  if (source instanceof Headers) {
    source.forEach((value, key) => {
      target.append(key, value);
    });
    return;
  }
  for (const [key, value] of Object.entries(source)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        target.append(key, item);
      }
    } else if (value !== undefined) {
      target.set(key, value);
    }
  }
}

async function resolveClientHeaders(
  headerSource: RpcClientOptions["headers"],
  token: string | undefined,
  args: Parameters<HeaderFactory>,
): Promise<Headers> {
  const merged = new Headers();
  if (headerSource !== undefined) {
    const resolved = typeof headerSource === "function" ? await headerSource(...args) : headerSource;
    appendHeaderValues(merged, resolved);
  }
  if (token !== undefined && token !== "" && !merged.has("authorization")) {
    merged.set("authorization", `Bearer ${token}`);
  }
  return merged;
}

/**
 * Create a typed HTTP oRPC v2 harness client for `runtime`, `control`, `flow`,
 * extensible custom planes (`createPlaneClient`), and `/assets/*` fetches.
 */
export function createHarnessClient(options: HarnessClientOptions): HarnessClient {
  const { publicBase, absoluteBase } = normalizeBases(options.baseUrl);
  const rpcBaseUrl = `${absoluteBase}/rpc`;
  const hasBearer = options.token !== undefined && options.token !== "";

  const rpcHeaders: RpcClientOptions["headers"] | undefined =
    hasBearer || options.headers !== undefined
      ? (clientOptions, path, input) =>
          resolveClientHeaders(options.headers, options.token, [clientOptions, path, input])
      : undefined;

  const rpcOptions: RpcClientOptions = {
    baseUrl: rpcBaseUrl,
    ...(rpcHeaders === undefined ? {} : { headers: rpcHeaders }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
  };

  const createPlaneClient = <TContract extends AnyContractRouter>(contract: TContract): PlaneClient<TContract> =>
    createRpcClient(contract, rpcOptions);

  const assetPathOf = (sessionId: string, kind: AssetKind, id: string): string =>
    `/assets/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}`;

  return {
    baseUrl: publicBase,
    runtime: createPlaneClient(runtimeContract),
    control: createPlaneClient(controlContract),
    flow: createPlaneClient(flowContract),
    createPlaneClient,
    assetUrl(sessionId, kind, id) {
      return `${publicBase}${assetPathOf(sessionId, kind, id)}`;
    },
    async fetchAsset(sessionId, kind, id, init) {
      const mergedHeaders = await resolveClientHeaders(options.headers, options.token, [
        { context: {} },
        [],
        undefined,
      ]);
      if (init?.headers !== undefined) {
        new Headers(init.headers).forEach((value, key) => {
          mergedHeaders.set(key, value);
        });
      }
      const requestUrl = `${absoluteBase}${assetPathOf(sessionId, kind, id)}`;
      const request = new Request(requestUrl, {
        ...init,
        headers: mergedHeaders,
      });
      return options.fetch !== undefined ? await options.fetch(request) : await globalThis.fetch(request);
    },
  };
}
