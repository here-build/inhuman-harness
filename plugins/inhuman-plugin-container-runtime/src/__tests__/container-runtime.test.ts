import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import type { InhumanTool, ProjectPluginContext } from "@inhuman.tools/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";

import {
  CONTAINER_RUNTIME_BOTS,
  CONTAINER_RUNTIME_TOOL_NAMES,
  ContainerRunnerError,
  type ContainerWorkspaceEnvPort,
  createContainerRuntimePlugin,
  WORKSPACE_ENVIRONMENT_SLOT,
} from "../index.js";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Record<string, unknown>;
}

interface MockRunnerHandle {
  readonly url: string;
  readonly requests: RecordedRequest[];
  readonly files: Map<string, string>;
  setNextBehavior(fn: ((req: RecordedRequest, res: ServerResponse) => Promise<boolean> | boolean) | null): void;
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw === "" ? {} : (JSON.parse(raw) as Record<string, unknown>);
}

async function startMockRunner(expectedToken: string): Promise<MockRunnerHandle> {
  const requests: RecordedRequest[] = [];
  const files = new Map<string, string>([
    ["README.md", "# Hello from L3 runner\nline 2\nline 3\n"],
    ["lib/helper.scm", "(define (add a b) (+ a b))\n"],
  ]);
  let override: ((req: RecordedRequest, res: ServerResponse) => Promise<boolean> | boolean) | null = null;

  const server: Server = createServer(async (req, res) => {
    const body = await readJsonBody(req);
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: req.headers,
      body,
    };
    requests.push(recorded);

    if (override !== null) {
      const handled = await override(recorded, res);
      if (handled) return;
    }

    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "invalid runner token" }));
      return;
    }

    if (req.url === "/v1/files/read") {
      const filePath = String(body.path ?? "");
      const content = files.get(filePath);
      if (content === undefined) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `file not found: ${filePath}` }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          path: filePath,
          content,
          bytes: Buffer.byteLength(content, "utf8"),
          truncated: false,
        }),
      );
      return;
    }

    if (req.url === "/v1/files/write") {
      const filePath = String(body.path ?? "");
      const content = String(body.content ?? "");
      files.set(filePath, content);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          path: filePath,
          bytes: Buffer.byteLength(content, "utf8"),
        }),
      );
      return;
    }

    if (req.url === "/v1/files/list") {
      const dirPath = String(body.path ?? ".");
      const prefix = dirPath === "." ? "" : `${dirPath.replace(/\/+$/, "")}/`;
      const entries = [...files.entries()]
        .filter(([key]) => prefix === "" || key.startsWith(prefix))
        .map(([key, value]) => ({
          name: key.split("/").at(-1) ?? key,
          path: key,
          kind: "file" as const,
          bytes: Buffer.byteLength(value, "utf8"),
        }));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ path: dirPath, entries }));
      return;
    }

    if (req.url === "/v1/cells/exec") {
      const env = (body.env ?? {}) as Record<string, string>;
      if (typeof env.HARNESS_GREP_PATTERN === "string") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            exitCode: 0,
            stdout: `README.md:1:# Hello from L3 runner (${env.HARNESS_GREP_PATTERN})\n`,
            stderr: "",
            durationMs: 7,
            timedOut: false,
          }),
        );
        return;
      }
      const cmd = Array.isArray(body.command) ? body.command : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          exitCode: 0,
          stdout: `executed:${JSON.stringify(cmd)}`,
          stderr: "",
          durationMs: 12,
          timedOut: false,
        }),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "unknown endpoint" }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    files,
    setNextBehavior(fn) {
      override = fn;
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
    },
  };
}

function projectContext(overrides: Partial<ProjectPluginContext> = {}): ProjectPluginContext {
  return {
    kernelId: "tenant-a:user-1",
    projectId: "proj-42",
    kind: "virtual",
    workspacePath: "/workspace/proj-42",
    ...overrides,
  };
}

function toolByName(tools: readonly unknown[] | undefined, name: string): InhumanTool {
  const found = (tools ?? []).find((t) => (t as { name?: string }).name === name) as InhumanTool | undefined;
  if (found === undefined) {
    throw new Error(`Expected tool ${name} to be registered`);
  }
  return found;
}

describe("@inhuman.tools/plugin-container-runtime", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) await fn();
    }
  });

  it("degrades cleanly to a no-op when runnerUrl is unset or empty", async () => {
    const unsetPlugin = createContainerRuntimePlugin({});
    const emptyPlugin = createContainerRuntimePlugin({ runnerUrl: "   " });

    expect(unsetPlugin.exclusiveSlots).toEqual([WORKSPACE_ENVIRONMENT_SLOT]);
    expect(emptyPlugin.exclusiveSlots).toEqual([WORKSPACE_ENVIRONMENT_SLOT]);
    expect(unsetPlugin.tools).toHaveLength(0);
    expect(emptyPlugin.tools).toHaveLength(0);
    expect(unsetPlugin.definition.bots).toHaveLength(0);

    const activatedUnset = await unsetPlugin.activateProject?.(projectContext(), {});
    const activatedEmpty = await emptyPlugin.activateProject?.(projectContext(), {});

    expect(activatedUnset).toBeUndefined();
    expect(activatedEmpty).toBeUndefined();
  });

  it("exposes well-known workspace tools, coding bots, bearer auth, and WorkspaceEnvPort over L3 HTTP", async () => {
    const runner = await startMockRunner("l3-secret-token");
    cleanups.push(() => runner.close());

    const plugin = createContainerRuntimePlugin({
      runnerUrl: runner.url,
      token: "l3-secret-token",
      timeoutMs: 5_000,
    });
    expect(plugin.exclusiveSlots).toEqual([WORKSPACE_ENVIRONMENT_SLOT]);
    expect(plugin.definition.bots?.map((b) => b.name)).toEqual(CONTAINER_RUNTIME_BOTS.map((b) => b.name));

    const activated = await plugin.activateProject?.(projectContext(), {});
    expect(activated).toBeDefined();
    expect(activated?.workspaceEnv).toBeDefined();

    const tools = activated?.tools as readonly InhumanTool[];
    expect(tools.map((t) => t.name)).toEqual([...CONTAINER_RUNTIME_TOOL_NAMES]);
    expect(tools.map((t) => t.name)).toEqual([
      "read_file",
      "list_dir",
      "grep",
      "glob",
      "write_file",
      "edit_file",
      "shell",
    ]);

    // 1. read_file with offset/limit/lineNumbers
    const readResult = (await toolByName(tools, "read_file").execute({
      path: "README.md",
      offset: 1,
      limit: 2,
      lineNumbers: true,
    })) as { ok: boolean; text: string };
    expect(readResult.ok).toBe(true);
    expect(readResult.text).toBe("1: # Hello from L3 runner\n2: line 2");

    const firstReq = runner.requests[0]!;
    expect(firstReq.headers.authorization).toBe("Bearer l3-secret-token");
    expect(firstReq.headers["x-harness-project-id"]).toBe("proj-42");
    expect(firstReq.headers["x-harness-workspace"]).toBe("/workspace/proj-42");
    expect(firstReq.headers["x-harness-kernel-id"]).toBe("tenant-a:user-1");

    // 2. write_file
    const writeResult = (await toolByName(tools, "write_file").execute({
      path: "src/index.ts",
      content: "export function hi() {\n  const x = 1;\n  return x;\n}\n",
    })) as { ok: boolean; text: string };
    expect(writeResult.ok).toBe(true);
    expect(writeResult.text).toContain("wrote src/index.ts");

    // 3. edit_file (fuzzy uniform-indent match over read+write)
    const editResult = (await toolByName(tools, "edit_file").execute({
      path: "src/index.ts",
      old_string: "const x = 1;\nreturn x;",
      new_string: "const x = 42;\nreturn x;",
    })) as { ok: boolean; text: string };
    expect(editResult.ok).toBe(true);
    expect(editResult.text).toContain("via indent match");
    expect(runner.files.get("src/index.ts")).toBe("export function hi() {\n  const x = 42;\n  return x;\n}\n");

    // 4. list_dir
    const listResult = (await toolByName(tools, "list_dir").execute({
      path: ".",
      depth: 2,
    })) as { ok: boolean; value: { path: string; entries: Array<{ path: string }> } };
    expect(listResult.ok).toBe(true);
    expect(listResult.value.entries.map((e) => e.path)).toEqual(["README.md", "lib/helper.scm", "src/index.ts"]);

    // 5. glob
    const globResult = (await toolByName(tools, "glob").execute({
      pattern: "*.ts",
    })) as { ok: boolean; text: string; value: { paths: string[] } };
    expect(globResult.ok).toBe(true);
    expect(globResult.value.paths).toEqual(["src/index.ts"]);

    // 6. grep
    const grepResult = (await toolByName(tools, "grep").execute({
      pattern: "Hello",
    })) as { ok: boolean; text: string };
    expect(grepResult.ok).toBe(true);
    expect(grepResult.text).toContain("README.md:1:# Hello from L3 runner (Hello)");

    // 7. shell
    const shellResult = (await toolByName(tools, "shell").execute({
      command: "echo hi",
      cwd: "src",
    })) as { ok: boolean; text: string };
    expect(shellResult.ok).toBe(true);
    expect(shellResult.text).toBe('executed:["/bin/sh","-c","echo hi"]');

    // 8. WorkspaceEnvPort.canonicalizePath & readModuleFile
    const env = activated?.workspaceEnv as ContainerWorkspaceEnvPort;
    expect(env.logicalRoot).toBe("/workspace/proj-42");
    expect(env.canonicalizePath("src/index.ts")).toBe("/workspace/proj-42/src/index.ts");
    expect(env.canonicalizePath("../../etc/passwd")).toBeNull();
    expect(env.canonicalizePath("/etc/passwd")).toBeNull();
    expect(env.resolveCanonicalPathSync?.("src/../README.md")).toBe("/workspace/proj-42/README.md");
    expect(env.probeWriteTarget?.("src/new.ts")).toEqual({
      exists: false,
      isDirectory: false,
      canonicalPath: "/workspace/proj-42/src/new.ts",
    });
    expect(env.probeWriteTarget?.("../../escape.ts")).toEqual({ exists: false });

    const scmContent = await env.readModuleFile?.("/workspace/proj-42/lib", "helper.scm");
    expect(scmContent).toBe("(define (add a b) (+ a b))\n");

    await expect(env.readModuleFile?.("/workspace/proj-42/lib", "../README.md")).rejects.toThrow(ContainerRunnerError);
  });

  it("handles runner 403, 500, and request timeouts with typed ContainerRunnerError", async () => {
    const runner = await startMockRunner("expected-token");
    cleanups.push(() => runner.close());

    const badTokenPlugin = createContainerRuntimePlugin({
      runnerUrl: runner.url,
      token: "wrong-token",
      timeoutMs: 2_000,
    });
    const badActivated = await badTokenPlugin.activateProject?.(projectContext(), {});
    const badReadTool = toolByName(badActivated?.tools as readonly InhumanTool[], "read_file");

    await expect(badReadTool.execute({ path: "README.md" })).rejects.toMatchObject({
      name: "ContainerRunnerError",
      code: "HTTP_ERROR",
      status: 403,
    });

    const goodPlugin = createContainerRuntimePlugin({
      runnerUrl: runner.url,
      token: "expected-token",
      timeoutMs: 150,
    });
    const activated = await goodPlugin.activateProject?.(projectContext(), {});
    const readTool = toolByName(activated?.tools as readonly InhumanTool[], "read_file");

    runner.setNextBehavior((_req, res) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "runner sandbox crashed" }));
      return true;
    });

    await expect(readTool.execute({ path: "README.md" })).rejects.toMatchObject({
      name: "ContainerRunnerError",
      code: "HTTP_ERROR",
      status: 500,
    });

    runner.setNextBehavior(async (_req, res) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (!res.writableEnded) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ path: "README.md", content: "late", bytes: 4 }));
      }
      return true;
    });

    await expect(readTool.execute({ path: "README.md" })).rejects.toMatchObject({
      name: "ContainerRunnerError",
      code: "TIMEOUT",
    });
  });
});
