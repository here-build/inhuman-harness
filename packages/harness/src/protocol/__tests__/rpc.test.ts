import { controlContract } from "@inhuman.tools/rpc-control";
import {
  flowAnswerSchema,
  flowCancelInput,
  flowContract,
  flowResult,
  flowStepSchema,
  flowSubmitInput,
  isRpcContractError,
  listProcedures,
} from "@inhuman.tools/rpc-core";
import { localContract } from "@inhuman.tools/rpc-local";
import { runtimeContract } from "@inhuman.tools/rpc-runtime";
import { ORPCError } from "@orpc/client";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  approvalDecideInput,
  connectionCreateInput,
  controlContract as harnessControlContract,
  flowContract as harnessFlowContract,
  isRpcContractError as harnessIsRpcContractError,
  listProcedures as harnessListProcedures,
  runtimeContract as harnessRuntimeContract,
  sessionCreateInput,
  sessionEvalInput,
  sessionPatchSettingsInput,
  turnStartInput,
} from "../rpc/index.js";

describe("v2 HTTP oRPC contract planes and metadata", () => {
  it("re-exports canonical contracts via protocol/rpc and lists unique parameterized REST routes", () => {
    expect(harnessRuntimeContract).toBe(runtimeContract);
    expect(harnessControlContract).toBe(controlContract);
    expect(harnessFlowContract).toBe(flowContract);
    expect(harnessListProcedures).toBe(listProcedures);
    expect(harnessIsRpcContractError).toBe(isRpcContractError);

    const runtimeEntries = listProcedures(runtimeContract);
    const controlEntries = listProcedures(controlContract);
    const flowEntries = listProcedures(flowContract);
    const localEntries = listProcedures(localContract);
    const allEntries = [...runtimeEntries, ...controlEntries, ...flowEntries, ...localEntries];

    expect({
      runtime: runtimeEntries.length,
      control: controlEntries.length,
      flow: flowEntries.length,
      local: localEntries.length,
      total: allEntries.length,
    }).toEqual({
      runtime: 19,
      control: 30,
      flow: 2,
      local: 6,
      total: 57,
    });

    const routeKeys = allEntries.map(
      (entry) => `${entry.procedure["~orpc"].route.method} ${entry.procedure["~orpc"].route.path}`,
    );
    expect(new Set(routeKeys).size).toBe(allEntries.length);

    for (const entry of runtimeEntries) {
      expect(entry.meta).toMatchObject({
        plane: "runtime",
        audience: "client",
        contours: ["local", "server"],
        allowRemote: true,
      });
    }
    for (const entry of controlEntries) {
      expect(entry.meta).toMatchObject({
        plane: "control",
        audience: "operator",
        contours: ["local", "server"],
        allowRemote: true,
      });
    }
    for (const entry of flowEntries) {
      expect(entry.meta).toMatchObject({
        plane: "flow",
        audience: "client",
        contours: ["local", "server"],
        allowRemote: true,
      });
    }
    for (const entry of localEntries) {
      expect(entry.meta).toMatchObject({
        plane: "local",
        audience: "operator",
        contours: ["local"],
        allowRemote: false,
      });
    }

    expect(runtimeContract.turns.continue["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/runtime/sessions/{sessionId}/turns/{turnId}/continue",
    });
    expect(runtimeContract.turns.continue["~orpc"].meta).toMatchObject({
      plane: "runtime",
      target: "session",
      audience: "client",
    });
    expect(runtimeContract.sessions.patchSettings["~orpc"].route).toMatchObject({
      method: "PATCH",
      path: "/runtime/sessions/{sessionId}/settings",
    });
    expect(controlContract.sessions.eval["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/control/sessions/{sessionId}/evals",
    });
    expect(controlContract.sessions.eval["~orpc"].meta.idempotent).toBe(true);
    expect(controlContract.connections.create["~orpc"].meta.mayFlow).toBe(true);
    expect(controlContract.connections.startAuth["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/control/connections/{connectionId}/auth",
    });
    expect(controlContract.connections.startAuth["~orpc"].meta.mayFlow).toBe(true);
    expect(flowContract.submit["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/flow/{flowId}/submit",
    });
    expect(localContract.daemon.shutdown["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/local/daemon/shutdown",
    });
    expect(localContract.remote.startLogin["~orpc"].meta.mayFlow).toBe(true);
  });

  it("classifies oRPC contract errors vs internal and transport errors", () => {
    expect({
      unauthorized: isRpcContractError(new ORPCError("UNAUTHORIZED", { message: "auth" })),
      forbidden: isRpcContractError(new ORPCError("FORBIDDEN", { message: "nope" })),
      notFound: isRpcContractError(new ORPCError("NOT_FOUND", { message: "missing" })),
      badRequest: isRpcContractError(new ORPCError("BAD_REQUEST", { message: "x" })),
      validation: isRpcContractError(new ORPCError("INPUT_VALIDATION_FAILED", { message: "x" })),
      conflict: isRpcContractError(new ORPCError("CONFLICT", { message: "busy" })),
      precondition: isRpcContractError(new ORPCError("PRECONDITION_FAILED", { message: "stale" })),
      internal: isRpcContractError(new ORPCError("INTERNAL_SERVER_ERROR", { message: "boom" })),
      transport: isRpcContractError(new Error("rpc: socket closed")),
      nonError: isRpcContractError({ code: "BAD_REQUEST" }),
    }).toEqual({
      unauthorized: true,
      forbidden: true,
      notFound: true,
      badRequest: true,
      validation: true,
      conflict: true,
      precondition: true,
      internal: false,
      transport: false,
      nonError: false,
    });
  });
});

describe("v2 flow and procedure validation schemas", () => {
  it("validates flowStepSchema, flowAnswerSchema, flowResult, and flow submit/cancel inputs", () => {
    const stepInput = flowStepSchema.parse({
      kind: "input",
      title: "API Key",
      description: "Paste your token",
      secret: true,
    });
    const stepOpenUrl = flowStepSchema.parse({
      kind: "open-url",
      url: "https://example.com/authorize?state=1",
      title: "Sign in",
      code: "ABCD-1234",
      input: "text",
    });

    expect(stepInput).toEqual({
      kind: "input",
      title: "API Key",
      description: "Paste your token",
      secret: true,
    });
    expect(stepOpenUrl).toEqual({
      kind: "open-url",
      url: "https://example.com/authorize?state=1",
      title: "Sign in",
      code: "ABCD-1234",
      input: "text",
    });
    expect(flowStepSchema.safeParse({ kind: "open-url", url: "not-a-url" }).success).toBe(false);
    expect(flowStepSchema.safeParse({ kind: "ui", form: "legacy" }).success).toBe(false);

    expect({
      text: flowAnswerSchema.parse({ kind: "text", input: "sk-123" }),
      opened: flowAnswerSchema.parse({ kind: "opened", url: "https://example.com/authorize" }),
      dismiss: flowAnswerSchema.parse({ kind: "dismiss" }),
      legacyAccept: flowAnswerSchema.safeParse({ kind: "accept" }).success,
      strictExtra: flowAnswerSchema.safeParse({ kind: "dismiss", extra: true }).success,
    }).toEqual({
      text: { kind: "text", input: "sk-123" },
      opened: { kind: "opened", url: "https://example.com/authorize" },
      dismiss: { kind: "dismiss" },
      legacyAccept: false,
      strictExtra: false,
    });

    const connectResultSchema = flowResult(z.object({ connectionId: z.string() }));
    expect({
      done: connectResultSchema.parse({ status: "done", result: { connectionId: "conn-1" } }),
      cancelled: connectResultSchema.parse({ status: "cancelled" }),
      needsInput: connectResultSchema.parse({
        status: "needs_input",
        flowId: "flow_1",
        expiresAtMs: 123456,
        step: stepInput,
      }),
      emptyFlowId: connectResultSchema.safeParse({
        status: "needs_input",
        flowId: "   ",
        expiresAtMs: 123456,
        step: stepInput,
      }).success,
      submit: flowSubmitInput.parse({ flowId: "flow_1", answer: { kind: "text", input: "abc" } }),
      cancel: flowCancelInput.parse({ flowId: "flow_1" }),
    }).toEqual({
      done: { status: "done", result: { connectionId: "conn-1" } },
      cancelled: { status: "cancelled" },
      needsInput: {
        status: "needs_input",
        flowId: "flow_1",
        expiresAtMs: 123456,
        step: stepInput,
      },
      emptyFlowId: false,
      submit: { flowId: "flow_1", answer: { kind: "text", input: "abc" } },
      cancel: { flowId: "flow_1" },
    });
  });

  it("validates runtime and control procedure input schemas without a daemon host", () => {
    expect({
      projectSession: sessionCreateInput.parse({
        scope: { kind: "project", projectId: "proj-1" },
        settings: { model: "grok-4", connectionId: "xai" },
      }),
      globalSession: sessionCreateInput.parse({
        scope: { kind: "global" },
      }),
      patchSettings: sessionPatchSettingsInput.parse({
        sessionId: "s1",
        connectionId: "c1",
        reasoningEffort: "high",
        disabledMcpConnections: { github: true },
      }),
      turnStart: turnStartInput.parse({
        sessionId: "s1",
        prompt: "hi",
        idempotencyKey: "k1",
      }),
      evalDefaultPolicy: sessionEvalInput.parse({
        sessionId: "s1",
        requestId: "r1",
        expr: "(+ 1 1)",
      }),
      evalSourceWithoutPath: sessionEvalInput.safeParse({
        sessionId: "s1",
        requestId: "r1",
        expr: "x",
        source: "file",
      }).success,
      driverConnection: connectionCreateInput.parse({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Local",
      }),
      mcpConnection: connectionCreateInput.parse({
        source: { kind: "mcp", input: "https://mcp.example.com/mcp" },
      }),
      approval: approvalDecideInput.parse({
        sessionId: "s1",
        approvalId: "a1",
        decision: "allow",
      }),
    }).toEqual({
      projectSession: {
        scope: { kind: "project", projectId: "proj-1" },
        settings: { model: "grok-4", connectionId: "xai" },
      },
      globalSession: {
        scope: { kind: "global" },
      },
      patchSettings: {
        sessionId: "s1",
        connectionId: "c1",
        reasoningEffort: "high",
        disabledMcpConnections: { github: true },
      },
      turnStart: {
        sessionId: "s1",
        prompt: "hi",
        idempotencyKey: "k1",
      },
      evalDefaultPolicy: {
        sessionId: "s1",
        requestId: "r1",
        expr: "(+ 1 1)",
        policy: "auto",
      },
      evalSourceWithoutPath: false,
      driverConnection: {
        source: { kind: "driver", driver: "openai-compat" },
        name: "Local",
      },
      mcpConnection: {
        source: { kind: "mcp", input: "https://mcp.example.com/mcp" },
      },
      approval: {
        sessionId: "s1",
        approvalId: "a1",
        decision: "allow",
      },
    });
  });
});
