import { posix } from "node:path";

import {
  defineTool,
  InhumanPlugin,
  type ProjectPluginContext,
  type WorkspaceEnvPort,
  type WriteAdmitProbe,
} from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

import { CONTAINER_RUNTIME_BOTS } from "./bots.js";
import { applyFuzzyEdit } from "./fuzzy-match.js";

export { CONTAINER_RUNTIME_BOTS } from "./bots.js";
export { applyFuzzyEdit, type FuzzyEditResult, type FuzzyMatchStage } from "./fuzzy-match.js";

export const CONTAINER_RUNTIME_PLUGIN_NAME = "@inhuman.tools/plugin-container-runtime";
export const WORKSPACE_ENVIRONMENT_SLOT = "workspace-environment";
export const CONTAINER_RUNTIME_TOOL_NAMES = [
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "write_file",
  "edit_file",
  "shell",
] as const;

export const DEFAULT_RUNNER_TIMEOUT_MS = 30_000;
const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_EXEC_TIMEOUT_MS = 300_000;
const DEFAULT_GLOB_LIMIT = 500;
const DEFAULT_GREP_LIMIT = 50;

export type ContainerRunnerErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_PATH"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "INVALID_RESPONSE";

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

function optionalInt(description: string, min: number) {
  return z.preprocess(
    (value) => (value === "" || value === null ? undefined : typeof value === "string" ? Number(value) : value),
    z.number().int().min(min).optional().describe(description),
  );
}

function optionalString(description: string) {
  return z.preprocess(
    (value) => (value === "" || value === null ? undefined : value),
    z.string().optional().describe(description),
  );
}

function optionalBool(description: string) {
  return z.preprocess((value) => {
    if (value === "true") return true;
    if (value === "false") return false;
    return value;
  }, z.boolean().optional().describe(description));
}

const toolOutcomeSchema = z.object({
  ok: z.boolean(),
  text: z.string().optional(),
  value: z.unknown().optional(),
  code: z.string().optional(),
});

const readFileInputSchema = z.object({
  path: z.string().min(1).describe("File path, relative to the project root."),
  offset: optionalInt("First line to return, 1-based.", 1),
  limit: optionalInt("How many lines to return from offset.", 1),
  lineNumbers: optionalBool("Prefix each returned line with its 1-based line number ('42: ...'). Defaults to false."),
});

const runnerReadFileOutputSchema = z.object({
  path: z.string(),
  content: z.string(),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean().optional(),
});

const writeFileInputSchema = z.object({
  path: z.string().min(1).describe("File path, relative to the project root."),
  content: z.string().describe("The file's complete new contents."),
  overwriteExisting: optionalBool("Set true to replace an existing file."),
  description: optionalString("Short human-readable description of the file write."),
});

const runnerWriteFileOutputSchema = z.object({
  ok: z.literal(true),
  path: z.string(),
  bytes: z.number().int().nonnegative(),
});

const editFileInputSchema = z.object({
  path: z.string().min(1).describe("File path, relative to the project root."),
  old_string: z.string().describe("The text to replace. Must not be empty."),
  new_string: z.string().describe("The replacement text. Empty deletes the old text."),
  replace_all: optionalBool("Replace every occurrence instead of failing when the old text is not unique."),
  description: optionalString("Short human-readable description of the edit."),
});

const listDirEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  kind: z.enum(["file", "directory", "symlink", "other"]),
  bytes: z.number().int().nonnegative().optional(),
});

const listDirInputSchema = z.object({
  path: z.string().default(".").describe("Directory path, relative to the project root. Use '.' for the root."),
  depth: optionalInt("How many levels to descend. Defaults to 1.", 1),
});

const runnerListDirOutputSchema = z.object({
  path: z.string(),
  entries: z.array(listDirEntrySchema),
});

const grepInputSchema = z.object({
  pattern: z.string().min(1).describe("Text or regex pattern to search for."),
  path: optionalString("Directory or file to search. Defaults to the project root."),
  glob: optionalString("Only search paths matching this glob, e.g. '*.ts' or 'src/**/*.ts'."),
  mode: optionalString("plain (default) or regex."),
  limit: optionalInt("Maximum matches to return. Defaults to 50.", 1),
  before: optionalInt("Context lines before each match.", 0),
  after: optionalInt("Context lines after each match.", 0),
});

const globInputSchema = z.object({
  pattern: z
    .string()
    .min(1)
    .describe("Glob, e.g. '**/*.ts' or 'src/**/*.json'. Patterns without '/' match recursively across subdirectories."),
  cwd: optionalString("Directory to search, relative to the project root. Defaults to the project root."),
  path: optionalString("Alias of cwd."),
  limit: optionalInt("Maximum paths to return. Defaults to 500.", 1),
});

const shellInputSchema = z.object({
  command: z.string().min(1).describe("The shell command to run."),
  cwd: optionalString("Working directory for this call, relative to the project root."),
  timeoutMs: z
    .number()
    .int()
    .min(1)
    .max(MAX_EXEC_TIMEOUT_MS)
    .optional()
    .describe("Optional per-call timeout in milliseconds."),
  description: optionalString("Short human-readable description of the command."),
});

const runnerExecCellOutputSchema = z.object({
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

function globToRegExp(rawPattern: string): RegExp {
  const normalized = rawPattern.replace(/^\.\//, "");
  const effective = normalized.includes("/") ? normalized : `**/${normalized}`;
  let out = "^";
  for (let i = 0; i < effective.length; i++) {
    const ch = effective[i]!;
    if (ch === "*") {
      if (effective[i + 1] === "*") {
        if (effective[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

function formatReadSlice(content: string, offset?: number, limit?: number, lineNumbers?: boolean): string {
  if (offset === undefined && limit === undefined && !lineNumbers) {
    return content;
  }
  const lines = content.split("\n");
  const startIdx = Math.max(0, (offset ?? 1) - 1);
  const endIdx = limit === undefined ? lines.length : startIdx + limit;
  const slice = lines.slice(startIdx, endIdx);
  if (lineNumbers) {
    return slice.map((line, i) => `${startIdx + i + 1}: ${line}`).join("\n");
  }
  return slice.join("\n");
}

function relativeDepth(basePath: string, entryPath: string): number {
  const cleanBase = basePath === "." ? "" : basePath.replace(/^\/+|\/+$/g, "");
  const cleanEntry = entryPath.replace(/^\/+|\/+$/g, "");
  const rel =
    cleanBase !== "" && cleanEntry.startsWith(`${cleanBase}/`) ? cleanEntry.slice(cleanBase.length + 1) : cleanEntry;
  if (rel === "" || rel === ".") return 0;
  return rel.split("/").length;
}

const CONTAINER_GREP_SCRIPT = `
set -eu
TARGET="$HARNESS_GREP_TARGET"
LIMIT="$HARNESS_GREP_LIMIT"
if command -v rg >/dev/null 2>&1; then
  set -- --no-heading --line-number --color=never
  if [ "$HARNESS_GREP_MODE" != "regex" ]; then
    set -- "$@" -F
  fi
  if [ -n "\${HARNESS_GREP_GLOB:-}" ]; then
    set -- "$@" --glob "$HARNESS_GREP_GLOB"
  fi
  if [ "\${HARNESS_GREP_BEFORE:-0}" -gt 0 ]; then
    set -- "$@" -B "$HARNESS_GREP_BEFORE"
  fi
  if [ "\${HARNESS_GREP_AFTER:-0}" -gt 0 ]; then
    set -- "$@" -A "$HARNESS_GREP_AFTER"
  fi
  rg "$@" -- "$HARNESS_GREP_PATTERN" "$TARGET" | head -n "$LIMIT" || true
else
  set -- -rn
  if [ "$HARNESS_GREP_MODE" != "regex" ]; then
    set -- "$@" -F
  else
    set -- "$@" -E
  fi
  if [ -n "\${HARNESS_GREP_GLOB:-}" ]; then
    set -- "$@" --include="$HARNESS_GREP_GLOB"
  fi
  if [ "\${HARNESS_GREP_BEFORE:-0}" -gt 0 ]; then
    set -- "$@" -B "$HARNESS_GREP_BEFORE"
  fi
  if [ "\${HARNESS_GREP_AFTER:-0}" -gt 0 ]; then
    set -- "$@" -A "$HARNESS_GREP_AFTER"
  fi
  grep "$@" -- "$HARNESS_GREP_PATTERN" "$TARGET" | head -n "$LIMIT" || true
fi
`.trim();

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
        runnerReadFileOutputSchema,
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
    name: "read_file",
    description: "Read a UTF-8 file from the workspace.",
    class: "read",
    representation: "both",
    input: readFileInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      const result = await callRunnerJson(
        transport,
        "/v1/files/read",
        { path: relPath, maxBytes: MAX_READ_BYTES },
        runnerReadFileOutputSchema,
        { signal: ctx.signal },
      );
      const text = formatReadSlice(result.content, input.offset, input.limit, input.lineNumbers);
      return { ok: true, text, value: result };
    },
  });

  const listDirTool = defineTool({
    name: "list_dir",
    description: "List files and directories inside the workspace.",
    class: "read",
    representation: "both",
    input: listDirInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      const depth = input.depth ?? 1;
      const result = await callRunnerJson(
        transport,
        "/v1/files/list",
        { path: relPath, recursive: depth > 1 },
        runnerListDirOutputSchema,
        { signal: ctx.signal },
      );
      const entries =
        depth > 1 ? result.entries.filter((entry) => relativeDepth(relPath, entry.path) <= depth) : result.entries;
      const text = entries.map((entry) => (entry.kind === "directory" ? `${entry.path}/` : entry.path)).join("\n");
      return { ok: true, text, value: { path: result.path, entries } };
    },
  });

  const globTool = defineTool({
    name: "glob",
    description: "Find file paths in the workspace matching a glob pattern.",
    class: "read",
    representation: "both",
    input: globInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      const base = input.cwd ?? input.path ?? ".";
      const relBase = toRelativeWorkspacePath(logicalRoot, base);
      const limit = input.limit ?? DEFAULT_GLOB_LIMIT;
      const result = await callRunnerJson(
        transport,
        "/v1/files/list",
        { path: relBase, recursive: true },
        runnerListDirOutputSchema,
        { signal: ctx.signal },
      );
      const re = globToRegExp(input.pattern);
      const basePrefix = relBase === "." ? "" : `${relBase}/`;
      const matches: string[] = [];
      for (const entry of result.entries) {
        if (entry.kind === "directory") continue;
        const candidate = basePrefix !== "" && entry.path.startsWith(basePrefix)
          ? entry.path.slice(basePrefix.length)
          : entry.path;
        if (re.test(candidate)) {
          matches.push(entry.path);
          if (matches.length >= limit) break;
        }
      }
      return { ok: true, text: matches.join("\n"), value: { paths: matches } };
    },
  });

  const grepTool = defineTool({
    name: "grep",
    description: "Search file contents in the workspace using plain text or regex.",
    class: "read",
    representation: "both",
    input: grepInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      const target = toRelativeWorkspacePath(logicalRoot, input.path ?? ".");
      const limit = input.limit ?? DEFAULT_GREP_LIMIT;
      const mode = input.mode === "regex" ? "regex" : "plain";
      const result = await callRunnerJson(
        transport,
        "/v1/cells/exec",
        {
          runtime: "command",
          command: ["/bin/sh", "-c", CONTAINER_GREP_SCRIPT],
          env: {
            HARNESS_GREP_PATTERN: input.pattern,
            HARNESS_GREP_TARGET: target,
            HARNESS_GREP_MODE: mode,
            HARNESS_GREP_LIMIT: String(limit),
            ...(input.glob === undefined ? {} : { HARNESS_GREP_GLOB: input.glob }),
            ...(input.before === undefined ? {} : { HARNESS_GREP_BEFORE: String(input.before) }),
            ...(input.after === undefined ? {} : { HARNESS_GREP_AFTER: String(input.after) }),
          },
          timeoutMs: transport.timeoutMs,
        },
        runnerExecCellOutputSchema,
        { signal: ctx.signal, timeoutMs: transport.timeoutMs + 2_000 },
      );
      const text = result.stdout.trimEnd();
      return { ok: true, text, value: result };
    },
  });

  const writeFileTool = defineTool({
    name: "write_file",
    description: "Write a UTF-8 file inside the workspace.",
    class: "write",
    representation: "both",
    input: writeFileInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      const result = await callRunnerJson(
        transport,
        "/v1/files/write",
        {
          path: relPath,
          content: input.content,
          createDirs: true,
        },
        runnerWriteFileOutputSchema,
        { signal: ctx.signal },
      );
      return {
        ok: true,
        text: `wrote ${result.path} (${result.bytes} bytes)`,
        value: result,
      };
    },
  });

  const editFileTool = defineTool({
    name: "edit_file",
    description:
      "Replace a stretch of text in an existing workspace file (supports exact, CRLF-normalized, trailing-whitespace, and uniform-indent matching).",
    class: "write",
    representation: "both",
    input: editFileInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      if (input.old_string === "") {
        return { ok: false, text: `edit_file: "old_string" must not be empty — use write_file instead.` };
      }
      if (input.old_string === input.new_string) {
        return { ok: false, text: `edit_file: "old_string" and "new_string" are identical — nothing to change.` };
      }
      const relPath = toRelativeWorkspacePath(logicalRoot, input.path);
      const readRes = await callRunnerJson(
        transport,
        "/v1/files/read",
        { path: relPath, maxBytes: MAX_READ_BYTES },
        runnerReadFileOutputSchema,
        { signal: ctx.signal },
      );
      const fuzzy = applyFuzzyEdit(readRes.content, input.old_string, input.new_string, input.replace_all === true);
      if (!fuzzy.ok) {
        return {
          ok: false,
          text:
            fuzzy.reason === "not_found"
              ? `edit_file: that exact text does not appear in ${relPath}.`
              : `edit_file: that text appears ${fuzzy.occurrences} times in ${relPath}. Include more surrounding lines or pass replace_all=true.`,
        };
      }
      const writeRes = await callRunnerJson(
        transport,
        "/v1/files/write",
        {
          path: relPath,
          content: fuzzy.content,
          createDirs: false,
        },
        runnerWriteFileOutputSchema,
        { signal: ctx.signal },
      );
      const stageSuffix = fuzzy.stage === "exact" ? "" : ` via ${fuzzy.stage} match`;
      return {
        ok: true,
        text: `edited ${writeRes.path} (${fuzzy.occurrences} replacement${fuzzy.occurrences === 1 ? "" : "s"}${stageSuffix}, ${writeRes.bytes} bytes)`,
        value: writeRes,
      };
    },
  });

  const shellTool = defineTool({
    name: "shell",
    description: "Run a command through /bin/sh inside the isolated container workspace.",
    class: "effect",
    representation: "both",
    input: shellInputSchema,
    output: toolOutcomeSchema,
    async run(input, ctx) {
      const relCwd = input.cwd === undefined ? undefined : toRelativeWorkspacePath(logicalRoot, input.cwd);
      const effectiveTimeoutMs = input.timeoutMs ?? transport.timeoutMs;
      const result = await callRunnerJson(
        transport,
        "/v1/cells/exec",
        {
          runtime: "command",
          command: ["/bin/sh", "-c", input.command],
          ...(relCwd === undefined ? {} : { cwd: relCwd }),
          timeoutMs: effectiveTimeoutMs,
        },
        runnerExecCellOutputSchema,
        { signal: ctx.signal, timeoutMs: effectiveTimeoutMs + 2_000 },
      );
      const parts: string[] = [];
      if (result.stdout !== "") parts.push(result.stdout.trimEnd());
      if (result.stderr !== "") parts.push(`stderr:\n${result.stderr.trimEnd()}`);
      if (result.timedOut) parts.push(`timed out after ${effectiveTimeoutMs}ms`);
      const ok = result.exitCode === 0 && !result.timedOut;
      if (!ok && parts.length === 0) {
        parts.push(`exit code ${result.exitCode}`);
      }
      return {
        ok,
        text: parts.join("\n"),
        value: result,
      };
    },
  });

  return [readFileTool, listDirTool, grepTool, globTool, writeFileTool, editFileTool, shellTool] as const;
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
    bots: normalizedUrl === null ? [] : CONTAINER_RUNTIME_BOTS,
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
