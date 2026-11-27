import { defineTool, InhumanPlugin, type WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";
import { z } from "zod";

const virtualDocsConfigSchema = z.object({
  rootLabel: z.string().min(1).default("virtual-workspace"),
  files: z.record(z.string(), z.string()).default({}),
});

function normalizeVirtualPath(rawPath: string): string {
  const stripped = rawPath.replace(/^\/+/, "");
  if (stripped === "" || stripped.includes("..")) {
    throw new Error(`Invalid virtual path: ${rawPath}`);
  }
  return stripped;
}

function createVirtualEnv(logicalRoot: string, files: Map<string, string>): WorkspaceEnvPort {
  return {
    logicalRoot,
    resolveCanonicalPathSync(rawPath) {
      const normalized = rawPath.startsWith(`${logicalRoot}/`)
        ? rawPath.slice(logicalRoot.length + 1)
        : rawPath.replace(/^\/+/, "");
      if (normalized.includes("..")) return null;
      return normalized === "" ? logicalRoot : `${logicalRoot}/${normalized}`;
    },
    probeWriteTarget(rawPath) {
      const normalized = rawPath.startsWith(`${logicalRoot}/`)
        ? rawPath.slice(logicalRoot.length + 1)
        : rawPath.replace(/^\/+/, "");
      if (normalized.includes("..")) {
        return { exists: false };
      }
      const canonicalPath = `${logicalRoot}/${normalized}`;
      const existing = files.get(normalized);
      return existing !== undefined
        ? { exists: true, isDirectory: false, canonicalPath, textContent: existing }
        : { exists: false, isDirectory: false, canonicalPath };
    },
  };
}

/**
 * Sample server-safe virtual workspace plugin (`WorkspaceEnvPort` + read/write tools)
 * demonstrating how to expose tenant-isolated virtual documents without touching container disk.
 */
export const virtualDocsPlugin = new InhumanPlugin({
  projectConfigSchema: virtualDocsConfigSchema,
  activateProject(ctx, rawConfig) {
    const cfg = virtualDocsConfigSchema.parse(rawConfig);
    const files = new Map<string, string>(Object.entries(cfg.files));

    return {
      workspaceEnv: createVirtualEnv(ctx.workspacePath, files),
      tools: [
        defineTool({
          name: "doc_read",
          description: "Read a document from the tenant's virtual workspace.",
          class: "read",
          representation: "tool",
          input: z.object({ path: z.string().min(1) }),
          output: z.object({ label: z.string(), path: z.string(), content: z.string() }),
          run({ path }) {
            const key = normalizeVirtualPath(path);
            const content = files.get(key);
            if (content === undefined) {
              throw new Error(`Document not found: ${key}`);
            }
            return { label: cfg.rootLabel, path: key, content };
          },
        }),
        defineTool({
          name: "doc_write",
          description: "Write a document inside the tenant's virtual workspace.",
          class: "write",
          representation: "tool",
          input: z.object({ path: z.string().min(1), content: z.string() }),
          output: z.object({ ok: z.literal(true), path: z.string(), bytes: z.number().int() }),
          run({ path, content }) {
            const key = normalizeVirtualPath(path);
            files.set(key, content);
            return { ok: true as const, path: key, bytes: Buffer.byteLength(content, "utf8") };
          },
        }),
      ],
    };
  },
});
