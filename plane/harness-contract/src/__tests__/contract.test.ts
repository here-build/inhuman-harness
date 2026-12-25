import { controlContract } from "@inhuman.tools/rpc-control";
import { flowContract, isRpcContractError, listProcedures } from "@inhuman.tools/rpc-core";
import { localContract } from "@inhuman.tools/rpc-local";
import { runtimeContract } from "@inhuman.tools/rpc-runtime";
import { ORPCError } from "@orpc/contract";
import { describe, expect, it } from "vitest";

import { fullContract, generateOpenApi } from "../spec/generate.js";

describe("composed HTTP oRPC v2 contract", () => {
  it("mounts all 4 planes with unique routes, plane-aligned auth metadata, and OpenAPI 3.1 coverage", async () => {
    const entries = listProcedures(fullContract);
    const routes = entries.map(
      (entry) => `${entry.procedure["~orpc"].route.method} ${entry.procedure["~orpc"].route.path}`,
    );

    const expectedMeta: Record<
      string,
      { readonly audience: string; readonly contours: readonly string[]; readonly allowRemote: boolean }
    > = {
      runtime: { audience: "client", contours: ["local", "server"], allowRemote: true },
      control: { audience: "operator", contours: ["local", "server"], allowRemote: true },
      local: { audience: "operator", contours: ["local"], allowRemote: false },
      flow: { audience: "client", contours: ["local", "server"], allowRemote: true },
    };

    const misses: string[] = [];
    for (const entry of entries) {
      const label = entry.path.join(".");
      const plane = entry.path[0] ?? "";
      const def = entry.procedure["~orpc"];
      const want = expectedMeta[plane];
      if (def.inputSchema === undefined) misses.push(`${label}: missing inputSchema`);
      if (def.outputSchema === undefined) misses.push(`${label}: missing outputSchema`);
      if (!def.route.summary) misses.push(`${label}: missing summary`);
      if (!def.route.path?.startsWith("/")) misses.push(`${label}: path must start with /`);
      if (def.route.path?.startsWith("/rpc/")) misses.push(`${label}: path must not include /rpc/ prefix`);
      if (entry.meta.plane !== plane) misses.push(`${label}: meta.plane=${entry.meta.plane}`);
      if (want === undefined) {
        misses.push(`${label}: unknown plane ${plane}`);
      } else {
        if (entry.meta.audience !== want.audience) misses.push(`${label}: audience=${entry.meta.audience}`);
        if (entry.meta.contours.join(",") !== want.contours.join(",")) {
          misses.push(`${label}: contours=${entry.meta.contours.join(",")}`);
        }
        if (entry.meta.allowRemote !== want.allowRemote) {
          misses.push(`${label}: allowRemote=${String(entry.meta.allowRemote)}`);
        }
      }
    }

    const doc = (await generateOpenApi("0.4.0")) as {
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };
    const opCount = Object.values(doc.paths).reduce((acc, item) => acc + Object.keys(item).length, 0);

    expect({
      counts: {
        runtime: listProcedures(runtimeContract).length,
        control: listProcedures(controlContract).length,
        local: listProcedures(localContract).length,
        flow: listProcedures(flowContract).length,
        total: entries.length,
        uniqueRoutes: new Set(routes).size,
        openApiOps: opCount,
      },
      misses,
      runtimeContinueMeta: doc.paths["/runtime/sessions/{sessionId}/turns/{turnId}/continue"]?.post,
      localRemoteFlowFlag: doc.paths["/local/remote/auth"]?.post?.["x-may-flow"],
    }).toEqual({
      counts: { runtime: 19, control: 30, local: 6, flow: 2, total: 57, uniqueRoutes: 57, openApiOps: 57 },
      misses: [],
      runtimeContinueMeta: expect.objectContaining({
        "x-rpc-plane": "runtime",
        "x-rpc-target": "session",
        "x-rpc-audience": "client",
      }),
      localRemoteFlowFlag: true,
    });
  });

  it("classifies contract errors cleanly", () => {
    const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
      ["UNAUTHORIZED", new ORPCError("UNAUTHORIZED"), true],
      ["FORBIDDEN", new ORPCError("FORBIDDEN"), true],
      ["NOT_FOUND", new ORPCError("NOT_FOUND"), true],
      ["CONFLICT", new ORPCError("CONFLICT"), true],
      ["PRECONDITION_FAILED", new ORPCError("PRECONDITION_FAILED"), true],
      ["INTERNAL_SERVER_ERROR", new ORPCError("INTERNAL_SERVER_ERROR"), false],
      ["plain Error", new Error("network failed"), false],
    ];
    expect(cases.map(([label, err]) => [label, isRpcContractError(err)])).toEqual(
      cases.map(([label, , want]) => [label, want]),
    );
  });
});
