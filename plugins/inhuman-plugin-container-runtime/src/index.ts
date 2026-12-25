import { posix } from "node:path";

import {
  defineTool,
  InhumanPlugin,
  type ProjectPluginContext,
  type WorkspaceEnvPort,
  type WriteAdmitProbe,
} from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

export const CONTAINER_RUNTIME_PLUGIN_NAME = "@inhuman.tools/plugin-container-runtime";
export const WORKSPACE_ENVIRONMENT_SLOT = "workspace-environment";
export const DEFAULT_RUNNER_TIMEOUT_MS = 30_000;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_EXEC_TIMEOUT_MS = 300_000;

export type ContainerRunnerErrorCode =
  "INVALID_CONFIG" | "INVALID_PATH" | "HTTP_ERROR" | "TIMEOUT" | "NETWORK_ERROR" | "INVALID_RESPONSE";

export class ContainerRunnerError extends Error {
  readonly code: ContainerRunnerErrorCode;
  readonly status?: number;

  constructor(code: ContainerRunnerErrorCode, message: string, options?: { status?: number; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ContainerRunnerError";
    this.code = code;
    this.status = options?.status;
  }
}

export interface ContainerRuntimePluginOptions {
  /** Base HTTP(S) URL of the isolated L3 workspace runner. Empty/unset degrades to a no-op plugin. */
  readonly runnerUrl?: string | null;
  /** Bearer token sent in `Authorization: Bearer <token>` on every runner request. */
  readonly token?: string | null;
  /** Default HTTP request timeout in milliseconds. Defaults to 30_000. */
  readonly timeoutMs?: number;
  /** Optional `fetch` implementation override (primarily for testing). */
  readonly fetchImpl?: typeof fetch;
}

export interface ContainerWorkspaceEnvPort extends WorkspaceEnvPort {
  /** Pure lexical canonicalization jailed to `logicalRoot` (returns `null` on escape or invalid path). */
  canonicalizePath(rawPath: string): string | null;
}

export const containerRuntimeProjectConfigSchema = z.object({
  /** Optional workspace identifier override forwarded in `X-Harness-Workspace`. */
  workspace: z.string().min(1).optional(),
  /** Optional logical root override inside the container workspace. */
  logicalRoot: z.string().min(1).optional(),
  /** Optional per-project HTTP timeout override in milliseconds. */
  timeoutMs: z.number().int().positive().max(MAX_EXEC_TIMEOUT_MS).optional(),
});

export type ContainerRuntimeProjectConfig = z.infer<typeof containerRuntimeProjectConfigSchema>;

const readFileInputSchema = z.object({
  path: z.string().min(1),
  maxBytes: z.number().int().positive().max(MAX_READ_BYTES).optional(),
});

const readFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
});

const writeFileInputSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
  createDirs: z.boolean().default(true),
});

const writeFileOutputSchema = z.object({
  ok: z.literal(true),
  path: z.string(),
  bytes: z.number().int().nonnegative(),
});

const listDirEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["file", "directory", "symlink", "other"]),
  bytes: z.number().int().nonnegative().optional(),
});

const listDirInputSchema = z.object({
  path: z.string().default("."),
  recursive: z.boolean().default(false),
});

const listDirOutputSchema = z.object({
  path: z.string(),
  entries: z.array(listDirEntrySchema),
});

const execCellInputSchema = z
  .object({
    runtime: z.enum(["node", "python", "command"]),
    code: z.string().min(1).optional(),
    command: z.array(z.string().min(1)).min(1).optional(),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).optional(),
    timeoutMs: z.number().int().positive().max(MAX_EXEC_TIMEOUT_MS).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.runtime === "command") {
      if (value.command === undefined || value.command.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: "command array is required when runtime is 'command'",
        });
      }
      return;
    }
    if (value.code === undefined || value.code.trim() === "") {
      ctx.addIssue({
        code: "custom",
        path: ["code"],
        message: `code is required when runtime is '${value.runtime}'`,
      });
    }
  });

const execCellOutputSchema = z.object({
  exitCode: z.number().int(),
  stdout: z.string(),
  stderr: z.string(),
  durationMs: z.number().nonnegative(),
  timedOut: z.boolean().optional(),
});

function normalizeRunnerUrl(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (error) {
    throw new ContainerRunnerError("INVALID_CONFIG", `Invalid runnerUrl: ${trimmed}`, { cause: error });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ContainerRunnerError(
      "INVALID_CONFIG",
      `runnerUrl must use http: or https: protocol, received ${parsed.protocol}`,
    );
  }
  return parsed.href.replace(/\/+$/, "");
}

function normalizeLogicalRoot(rawRoot: string): string {
  const trimmed = rawRoot.trim();
  if (trimmed === "" || trimmed.includes("\0")) {
    return "/workspace";
  }
  const rooted = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const normalized = posix.normalize(rooted);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

/**
 * Pure lexical canonicalization jailed strictly within `logicalRoot`.
 * Never touches the host filesystem or follows host symlinks.
 */
export function canonicalizeWorkspacePath(logicalRoot: string, rawPath: string): string | null {
  if (rawPath.includes("\0")) return null;
  const root = normalizeLogicalRoot(logicalRoot);
  const trimmed = rawPath.trim();
  if (trimmed === "" || trimmed === ".") return root;

  const candidate = trimmed.startsWith("/") ? posix.normalize(trimmed) : posix.resolve(root, trimmed);
  const cleaned = candidate.length > 1 ? candidate.replace(/\/+$/, "") : candidate;
  const rootPrefix = root === "/" ? "/" : `${root}/`;
  if (cleaned !== root && !cleaned.startsWith(rootPrefix)) {
    return null;
  }
  return cleaned;
}

function toRelativeWorkspacePath(logicalRoot: string, rawPath: string): string {
  const root = normalizeLogicalRoot(logicalRoot);
  const canonical = canonicalizeWorkspacePath(root, rawPath);
  if (canonical === null) {
    throw new ContainerRunnerError("INVALID_PATH", `Path escapes workspace root (${root}): ${rawPath}`);
  }
  if (canonical === root) return ".";
  return root === "/" ? canonical.slice(1) : canonical.slice(root.length + 1);
}

function resolveModuleRelativePath(logicalRoot: string, moduleRoot: string, relativePosixKey: string): string {
  if (moduleRoot.trim() === "" || moduleRoot.includes("\0")) {
    throw new ContainerRunnerError("INVALID_PATH", "Module loader root is empty or invalid");
  }
  if (relativePosixKey.trim() === "" || relativePosixKey.includes("\0") || relativePosixKey.startsWith("/")) {
    throw new ContainerRunnerError("INVALID_PATH", `Invalid module key: ${relativePosixKey}`);
  }
  const canonicalModuleRoot = canonicalizeWorkspacePath(logicalRoot, moduleRoot);
  if (canonicalModuleRoot === null) {
    throw new ContainerRunnerError("INVALID_PATH", `Module root escapes workspace: ${moduleRoot}`);
  }
  const resolved = posix.resolve(canonicalModuleRoot, relativePosixKey);
  const modulePrefix = canonicalModuleRoot === "/" ? "/" : `${canonicalModuleRoot}/`;
  if (resolved !== canonicalModuleRoot && !resolved.startsWith(modulePrefix)) {
    throw new ContainerRunnerError("INVALID_PATH", `Module path escapes module root: ${relativePosixKey}`);
  }
  return toRelativeWorkspacePath(logicalRoot, resolved);
}

interface RunnerTransportConfig {
  readonly runnerUrl: string;
  readonly token: string | null;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly projectId: string;
  readonly kernelId: string;
  readonly workspace: string;
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

async function extractErrorMessage(response: Response): Promise<string> {
  try {
    const text = await response.text();
    if (text.trim() === "") return response.statusText || `HTTP ${response.status}`;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === "string" && record.error.trim() !== "") return record.error;
        if (typeof record.message === "string" && record.message.trim() !== "") return record.message;
      }
    } catch {
      // Fall back to plain text body.
    }
    return text.slice(0, 500);
  } catch {
    return response.statusText || `HTTP ${response.status}`;
  }
}

async function callRunnerJson<TOut>(
  transport: RunnerTransportConfig,
  endpointPath: string,
  body: Record<string, unknown>,
  outputSchema: z.ZodType<TOut>,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<TOut> {
  const effectiveTimeoutMs = options?.timeoutMs ?? transport.timeoutMs;
  const timeoutSignal = AbortSignal.timeout(effectiveTimeoutMs);
  const combinedSignal =
    options?.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "X-Harness-Project-Id": transport.projectId,
    "X-Harness-Workspace": transport.workspace,
    "X-Harness-Kernel-Id": transport.kernelId,
  };
  if (transport.token !== null && transport.token !== "") {
    headers.Authorization = `Bearer ${transport.token}`;
  }

  let response: Response;
  try {
    response = await transport.fetchImpl(`${transport.runnerUrl}${endpointPath}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
  } catch (error) {
    if (timeoutSignal.aborted || (isAbortError(error) && !(options?.signal?.aborted ?? false))) {
      throw new ContainerRunnerError("TIMEOUT", `Container runner request timed out after ${effectiveTimeoutMs}ms`, {
        cause: error,
      });
    }
    if (options?.signal?.aborted) {
      throw new ContainerRunnerError("TIMEOUT", "Container runner request aborted by caller", { cause: error });
    }
    throw new ContainerRunnerError(
      "NETWORK_ERROR",
      `Container runner request failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    const detail = await extractErrorMessage(response);
    throw new ContainerRunnerError(
      "HTTP_ERROR",
      `Container runner ${endpointPath} failed (${response.status}): ${detail}`,
      { status: response.status },
    );
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch (error) {
    throw new ContainerRunnerError("INVALID_RESPONSE", `Container runner ${endpointPath} returned invalid JSON`, {
      cause: error,
    });
  }

  const parsed = outputSchema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
    throw new ContainerRunnerError(
      "INVALID_RESPONSE",
      `Container runner ${endpointPath} response failed validation: ${detail}`,
    );
  }
  return parsed.data;
}

function createContainerWorkspaceEnv(logicalRoot: string, transport: RunnerTransportConfig): ContainerWorkspaceEnvPort {
  const canonicalize = (rawPath: string): string | null => canonicalizeWorkspacePath(logicalRoot, rawPath);

  return {
    logicalRoot,
    canonicalizePath: canonicalize,
    resolveCanonicalPath: canonicalize,
    resolveCanonicalPathSync: canonicalize,
    probeWriteTarget(rawPath: string): WriteAdmitProbe {
      const canonicalPath = canonicalize(rawPath);
      if (canonicalPath === null) {
        return { exists: false };
      }
      return { exists: false, isDirectory: false, canonicalPath };
    },
    async readModuleFile(moduleRoot: string, relativePosixKey: string): Promise<string> {
      const relPath = resolveModuleRelativePath(logicalRoot, moduleRoot, relativePosixKey);
      const result = await callRunnerJson(
        transport,
        "/v1/files/read",
        { path: relPath, maxBytes: MAX_READ_BYTES },
        readFileOutputSchema,
      );
      return result.content;
    },
    captureEnv(): Record<string, string> {
      return {
        cwd: logicalRoot,
        runtime: "container-runner",
        workspace: transport.workspace,
      };
    },
  };
}

function createContainerTools(logicalRoot: string, transport: RunnerTransportConfig) {
  const readFileTool = defineTool({
    name: "container_read_file",
    description: "Read a UTF-8 file from the isolated L3 container workspace over HTTP.",
    class: "read",
    representation: "tool",
    input: readFileInputSchema,
    output: readFileOutputSchema,
    async run(input, ctx) {
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      return await callRunnerJson(
        transport,
        "/v1/files/read",
        {
          path: relPath,
          ...(input.maxBytes === undefined ? {} : { maxBytes: input.maxBytes }),
        },
        readFileOutputSchema,
        { signal: ctx.signal },
      );
    },
  });

  const writeFileTool = defineTool({
    name: "container_write_file",
    description: "Write a UTF-8 file inside the isolated L3 container workspace over HTTP.",
    class: "write",
    representation: "tool",
    input: writeFileInputSchema,
    output: writeFileOutputSchema,
    async run(input, ctx) {
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      return await callRunnerJson(
        transport,
        "/v1/files/write",
        {
          path: relPath,
          content: input.content,
          createDirs: input.createDirs,
        },
        writeFileOutputSchema,
        { signal: ctx.signal },
      );
    },
  });

  const listDirTool = defineTool({
    name: "container_list_dir",
    description: "List files and directories inside the isolated L3 container workspace over HTTP.",
    class: "read",
    representation: "tool",
    input: listDirInputSchema,
    output: listDirOutputSchema,
    async run(input, ctx) {
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      return await callRunnerJson(
        transport,
        "/v1/files/list",
        {
          path: relPath,
          recursive: input.recursive,
        },
        listDirOutputSchema,
        { signal: ctx.signal },
      );
    },
  });

  const execCellTool = defineTool({
    name: "container_exec_cell",
    description: "Execute a structured Node, Python, or command cell inside the isolated L3 container workspace.",
    class: "effect",
    representation: "tool",
    input: execCellInputSchema,
    output: execCellOutputSchema,
    async run(input, ctx) {
      const relCwd = input.cwd === undefined ? undefined : toRelativeWorkspacePath(logicalRoot, input.cwd);
      const effectiveTimeoutMs = input.timeoutMs ?? transport.timeoutMs;
      return await callRunnerJson(
        transport,
        "/v1/cells/exec",
        {
          runtime: input.runtime,
          ...(input.code === undefined ? {} : { code: input.code }),
          ...(input.command === undefined ? {} : { command: input.command }),
          ...(relCwd === undefined ? {} : { cwd: relCwd }),
          ...(input.env === undefined ? {} : { env: input.env }),
          timeoutMs: effectiveTimeoutMs,
        },
        execCellOutputSchema,
        { signal: ctx.signal, timeoutMs: effectiveTimeoutMs + 2_000 },
      );
    },
  });

  return [readFileTool, writeFileTool, listDirTool, execCellTool] as const;
}

export function createContainerRuntimePlugin(
  options: ContainerRuntimePluginOptions = {},
): InhumanPlugin<ContainerRuntimeProjectConfig> {
  const normalizedUrl = normalizeRunnerUrl(options.runnerUrl);
  const normalizedToken = options.token?.trim() ? options.token.trim() : null;
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
  if (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
    throw new ContainerRunnerError(
      "INVALID_CONFIG",
      `timeoutMs must be a positive number, received ${defaultTimeoutMs}`,
    );
  }
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  return new InhumanPlugin<ContainerRuntimeProjectConfig>({
    exclusiveSlots: [WORKSPACE_ENVIRONMENT_SLOT],
    projectConfigSchema: containerRuntimeProjectConfigSchema,
    activateProject(ctx: ProjectPluginContext, rawConfig: ContainerRuntimeProjectConfig = {}) {
      if (normalizedUrl === null) {
        // Graceful no-op degradation: register zero container tools so the server stays in pure virtual mode.
        return undefined;
      }

      const parsed = containerRuntimeProjectConfigSchema.safeParse(rawConfig);
      const cfg = parsed.success ? parsed.data : {};
      const logicalRoot = normalizeLogicalRoot(cfg.logicalRoot ?? ctx.workspacePath);
      const workspace = cfg.workspace ?? ctx.workspacePath;
      const transport: RunnerTransportConfig = {
        runnerUrl: normalizedUrl,
        token: normalizedToken,
        timeoutMs: cfg.timeoutMs ?? defaultTimeoutMs,
        fetchImpl,
        projectId: ctx.projectId,
        kernelId: ctx.kernelId,
        workspace,
      };

      return {
        workspaceEnv: createContainerWorkspaceEnv(logicalRoot, transport),
        tools: createContainerTools(logicalRoot, transport),
      };
    },
  });
}
