/**
 * CLI --no-browser paste and browser open answer the same FlowStep loop (`control` + `flow`).
 */
import { Readable, Writable } from "node:stream";

import { createUnixRpc, type KernelRpc } from "@inhuman.tools/harness-sdk";
import type { FlowAnswer, FlowResult } from "@inhuman.tools/rpc-core";
import { expect, it } from "vitest";

import { ShellContext, type Streams } from "../context.js";
import { runMcp, type McpArgv } from "../mcp.js";

function capture(tty = false) {
  let stdout = "";
  let stderr = "";
  const streams: Streams = {
    stdin: Object.assign(new Readable({ read() {} }), { isTTY: tty }) as NodeJS.ReadStream,
    stdout: new Writable({
      write(chunk, _enc, cb) {
        stdout += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
    stderr: new Writable({
      write(chunk, _enc, cb) {
        stderr += String(chunk);
        cb();
      },
    }) as NodeJS.WriteStream,
  };
  return {
    streams,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

function fakeFlowRpc(handlers: {
  readonly startAuth?: (input: { connectionId: string }) => Promise<FlowResult<{ authenticated: true }>>;
  readonly create?: (input: unknown) => Promise<FlowResult<{ connectionId: string }>>;
  readonly submit?: (input: { flowId: string; answer: FlowAnswer }) => Promise<FlowResult<unknown>>;
  readonly cancel?: (input: { flowId: string }) => Promise<{ cancelled: boolean }>;
}): {
  rpc: KernelRpc;
  calls: Array<{ method: string; input: unknown }>;
} {
  const stubRpc = createUnixRpc("/tmp/unused.sock", {
    fetch: () => Promise.reject(new Error("unexpected fetch")),
  });
  const calls: Array<{ method: string; input: unknown }> = [];
  return {
    calls,
    rpc: {
      runtime: stubRpc.runtime,
      createPlaneClient: stubRpc.createPlaneClient,
      assetUrl: stubRpc.assetUrl,
      fetchAsset: stubRpc.fetchAsset,
      control: {
        ...stubRpc.control,
        connections: {
          ...stubRpc.control.connections,
          startAuth: async (input) => {
            calls.push({ method: "control.connections.startAuth", input });
            return await (handlers.startAuth?.(input) ??
              Promise.resolve({ status: "done", result: { authenticated: true } }));
          },
          create: async (input) => {
            calls.push({ method: "control.connections.create", input });
            return await (handlers.create?.(input) ??
              Promise.resolve({ status: "done", result: { connectionId: "id" } }));
          },
        },
      } as KernelRpc["control"],
      flow: {
        submit: async (input) => {
          calls.push({ method: "flow.submit", input });
          return await (handlers.submit?.(input) ??
            Promise.resolve({ status: "done", result: { authenticated: true } }));
        },
        cancel: async (input) => {
          calls.push({ method: "flow.cancel", input });
          return await (handlers.cancel?.(input) ?? Promise.resolve({ cancelled: true }));
        },
      },
      [Symbol.asyncDispose]: () => Promise.resolve(),
    },
  };
}

function base(over: Partial<McpArgv> & Pick<McpArgv, "mcpVerb">): McpArgv {
  return { kernel: "/tmp/harness-mcp", ...over };
}

it("mcp login CLI: opens the URL, or hands back the paste via flow.submit", async () => {
  const authorize = "https://auth.example/authorize?x=1&redirect_uri=http%3A%2F%2F127.0.0.1%3A9%2Fcallback";
  const loginStep: FlowResult<{ authenticated: true }> = {
    status: "needs_input",
    flowId: "f1",
    expiresAtMs: Date.now() + 60_000,
    step: {
      kind: "open-url",
      url: authorize,
      input: "password",
    },
  };

  const paste = fakeFlowRpc({
    startAuth: async () => loginStep,
    submit: async () => ({ status: "done", result: { authenticated: true } }),
  });
  const pasteCap = capture(true);
  const pasteResult = await runMcp(
    base({ mcpVerb: "login", name: "sentry", noBrowser: true }),
    new ShellContext(pasteCap.streams),
    {
      rpc: paste.rpc,
      readLine: async () => "http://127.0.0.1:9/callback?code=abc&state=st",
    },
  );

  const browser = fakeFlowRpc({
    startAuth: async () => loginStep,
    submit: async () => ({ status: "done", result: { authenticated: true } }),
  });
  const opened: string[] = [];
  const browserResult = await runMcp(
    base({ mcpVerb: "login", name: "sentry" }),
    new ShellContext(capture(true).streams),
    {
      rpc: browser.rpc,
      openBrowser: (url) => {
        opened.push(url);
      },
    },
  );

  expect({
    paste: {
      code: pasteResult.code,
      calls: paste.calls,
      printedAuthorize: pasteCap.stderr.includes(authorize),
    },
    browser: { code: browserResult.code, opened, calls: browser.calls },
  }).toEqual({
    paste: {
      code: 0,
      printedAuthorize: true,
      calls: [
        { method: "control.connections.startAuth", input: { connectionId: "sentry" } },
        {
          method: "flow.submit",
          input: {
            flowId: "f1",
            answer: { kind: "text", input: "http://127.0.0.1:9/callback?code=abc&state=st" },
          },
        },
      ],
    },
    browser: {
      code: 0,
      opened: [authorize],
      calls: [
        { method: "control.connections.startAuth", input: { connectionId: "sentry" } },
        {
          method: "flow.submit",
          input: { flowId: "f1", answer: { kind: "opened", url: authorize } },
        },
      ],
    },
  });
});

it("drives multi-step input flow during mcp add and cancels active flow when prompt fails", async () => {
  const createFlow = fakeFlowRpc({
    create: async () => ({
      status: "needs_input",
      flowId: "f-add",
      expiresAtMs: Date.now() + 60_000,
      step: { kind: "input", title: "Token", description: "Optional", secret: true },
    }),
    submit: async () => ({ status: "done", result: { connectionId: "my-mcp" } }),
  });
  const cap = capture(true);
  const res = await runMcp(
    base({ mcpVerb: "add", name: "my-mcp", url: "https://mcp.example.com/mcp" }),
    new ShellContext(cap.streams),
    { rpc: createFlow.rpc, readLine: async () => "secret-tok" },
  );
  expect(res).toEqual({ code: 0 });
  expect(cap.stdout).toBe("my-mcp\n");
  expect(createFlow.calls[1]).toEqual({
    method: "flow.submit",
    input: { flowId: "f-add", answer: { kind: "text", input: "secret-tok" } },
  });

  const cancelledFlow = fakeFlowRpc({
    startAuth: async () => ({
      status: "needs_input",
      flowId: "f-cancel",
      expiresAtMs: Date.now() + 60_000,
      step: { kind: "open-url", url: "https://auth.example/authorize", input: "password" },
    }),
  });
  const errCap = capture(true);
  const errRes = await runMcp(
    base({ mcpVerb: "login", name: "sentry", noBrowser: true }),
    new ShellContext(errCap.streams),
    { rpc: cancelledFlow.rpc, readLine: async () => "" },
  );
  expect(errRes).toEqual({ code: 1 });
  expect(cancelledFlow.calls.at(-1)).toEqual({
    method: "flow.cancel",
    input: { flowId: "f-cancel" },
  });
});
