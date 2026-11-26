import { createORPCClient } from "@orpc/client";
import type { AnyContractRouter, ContractRouterClient } from "@orpc/contract";
import { OpenAPILink, type OpenAPILinkOptions } from "@orpc/openapi-client/fetch";

export interface RpcClientOptions {
  /** Base URL including the `/rpc` mount prefix (e.g. `http://127.0.0.1:3000/rpc`). */
  readonly baseUrl: OpenAPILinkOptions<Record<never, never>>["url"];
  readonly headers?: OpenAPILinkOptions<Record<never, never>>["headers"];
  readonly fetch?: OpenAPILinkOptions<Record<never, never>>["fetch"];
  readonly interceptors?: OpenAPILinkOptions<Record<never, never>>["interceptors"];
}

/**
 * Create a typed HTTP oRPC client from any composed contract (single plane or multi-plane).
 * Uses `OpenAPILink` with `inputStructure: "compact"` so path params populate URL segments.
 */
export function createRpcClient<TContract extends AnyContractRouter>(
  contract: TContract,
  options: RpcClientOptions,
): ContractRouterClient<TContract> {
  const link = new OpenAPILink<Record<never, never>>(contract, {
    url: options.baseUrl,
    ...(options.headers === undefined ? {} : { headers: options.headers }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
  });
  return createORPCClient<ContractRouterClient<TContract>>(link);
}
