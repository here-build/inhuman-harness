import { controlContract } from "@inhuman.tools/rpc-control";
import { flowContract, isRpcContractError, listProcedures } from "@inhuman.tools/rpc-core";
import { localContract } from "@inhuman.tools/rpc-local";
import { runtimeContract } from "@inhuman.tools/rpc-runtime";
import { ORPCError } from "@orpc/contract";
import { describe, expect, it } from "vitest";

import { fullContract, generateOpenApi } from "../spec/generate.js";

describe("composed HTTP oRPC v2 contract", () => {
  const entries = listProcedures(fullContract);

  it("mounts 56 total procedures (18 runtime + 30 control + 6 local + 2 flow) with unique routes", () => {
    expect(listProcedures(runtimeContract)).toHaveLength(18);
    expect(listProcedures(controlContract)).toHaveLength(30);
    expect(listProcedures(localContract)).toHaveLength(6);
    expect(listProcedures(flowContract)).toHaveLength(2);
    expect(entries).toHaveLength(56);

    const routes = entries.map(
      (entry) => `${entry.procedure["~orpc"].route.method} ${entry.procedure["~orpc"].route.path}`,
    );
    expect(new Set(routes).size).toBe(entries.length);

    for (const entry of entries) {
      const def = entry.procedure["~orpc"];
      expect(def.inputSchema, entry.path.join(".")).toBeDefined();
      expect(def.outputSchema, entry.path.join(".")).toBeDefined();
      expect(def.route.summary, entry.path.join(".")).toBeTruthy();
      expect(def.route.path?.startsWith("/"), entry.path.join(".")).toBe(true);
      expect(def.route.path?.startsWith("/rpc/"), entry.path.join(".")).toBe(false);
    }
  });

  it("classifies contract errors cleanly", () => {
    expect(isRpcContractError(new ORPCError("UNAUTHORIZED"))).toBe(true);
    expect(isRpcContractError(new ORPCError("FORBIDDEN"))).toBe(true);
    expect(isRpcContractError(new ORPCError("NOT_FOUND"))).toBe(true);
    expect(isRpcContractError(new ORPCError("CONFLICT"))).toBe(true);
    expect(isRpcContractError(new ORPCError("PRECONDITION_FAILED"))).toBe(true);
    expect(isRpcContractError(new ORPCError("INTERNAL_SERVER_ERROR"))).toBe(false);
    expect(isRpcContractError(new Error("network failed"))).toBe(false);
  });

  it("generates OpenAPI 3.1 covering all 56 operations with x-harness-meta", async () => {
    const doc = (await generateOpenApi("0.4.0")) as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    const opCount = Object.values(doc.paths).reduce((acc, item) => acc + Object.keys(item).length, 0);
    expect(opCount).toBe(56);
    expect(doc.paths["/runtime/sessions/{sessionId}/turns/{turnId}/continue"]?.post).toMatchObject({
      "x-rpc-plane": "runtime",
      "x-rpc-target": "session",
      "x-rpc-audience": "client",
    });
    expect(doc.paths["/local/remote/auth"]?.post?.["x-may-flow"]).toBe(true);
  });
});
