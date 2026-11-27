import type { AnyContractRouter } from "@orpc/contract";
import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";

import { listProcedures, type ContractEntry } from "./meta.js";

export interface OpenApiSpecOptions {
  readonly title: string;
  readonly version: string;
  readonly description?: string;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete"] as const;

/**
 * Generate an OpenAPI 3.1 document from any composed plane contract tree,
 * attaching `x-harness-meta` (`plane`, `target`, `audience`, `contours`, `allowRemote`, `mayFlow`).
 */
export async function generateOpenApiSpec(
  contract: AnyContractRouter,
  options: OpenApiSpecOptions,
): Promise<Record<string, unknown>> {
  const generator = new OpenAPIGenerator({
    schemaConverters: [new ZodToJsonSchemaConverter()],
  });
  const doc = (await generator.generate(contract, {
    info: {
      title: options.title,
      version: options.version,
      license: { name: "MIT" },
      ...(options.description === undefined ? {} : { description: options.description }),
    },
    servers: [{ url: "/rpc" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Local or remote daemon bearer token (<kernel>/daemon.token)",
        },
      },
    },
    security: [{ bearerAuth: [] }],
  })) as unknown as Record<string, unknown>;

  const byMethodAndPath = new Map<string, ContractEntry>();
  for (const entry of listProcedures(contract)) {
    const method = (entry.procedure["~orpc"].route.method ?? "POST").toLowerCase();
    const path = entry.procedure["~orpc"].route.path ?? "/";
    byMethodAndPath.set(`${method}:${path}`, entry);
  }

  const paths = (doc.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  for (const [path, pathItem] of Object.entries(paths)) {
    for (const httpMethod of HTTP_METHODS) {
      const operation = pathItem[httpMethod];
      if (operation === undefined) continue;
      const entry = byMethodAndPath.get(`${httpMethod}:${path}`);
      if (entry === undefined) continue;
      operation["x-harness-meta"] = entry.meta;
      operation["x-rpc-plane"] = entry.meta.plane;
      operation["x-rpc-target"] = entry.meta.target;
      operation["x-rpc-audience"] = entry.meta.audience;
      if (entry.meta.mayFlow === true) operation["x-may-flow"] = true;
    }
  }

  return doc;
}
