import { createHarnessClient } from "@inhuman.tools/harness-peer/client";
import {
  bootstrapHarnessPostgres,
  PostgresKvStore,
  type PgDriverPort,
  type PgExecutor,
} from "@inhuman.tools/scope-plane/postgres";
import { createIsolatedPgliteSchema, getSharedPgliteDriver } from "@inhuman.tools/scope-plane/pglite";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  createPortableHarnessServer,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
  type PortablePrincipal,
} from "../portable-server.js";
import { listenCompat } from "../testkit/compat-server.js";
import { createVfsReadPlugin, driveFlow, openPlaneWs, waitUntil } from "./helpers/portable-e2e.js";

const DDL_SQL_RE = /^\s*(?:CREATE|ALTER|DROP|TRUNCATE)\b/i;

function forbidDdlDriver(inner: PgDriverPort): PgDriverPort {
  const guardSql = (sqlText: string): void => {
    if (DDL_SQL_RE.test(sqlText)) {
      throw new Error(`Runtime DDL forbidden: ${sqlText.slice(0, 80)}`);
    }
  };
  return {
    query(text, values) {
      guardSql(text);
      return inner.query(text, values);
    },
    transaction(fn) {
      return inner.transaction(async (rawTx) => {
        const guardedTx: PgExecutor = {
          query(text, values) {
            guardSql(text);
            return rawTx.query(text, values);
          },
        };
        return fn(guardedTx);
      });
    },
  };
}

function toSchemeExpr(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") return String(value);
  if (typeof value === "boolean") return value ? "#t" : "#f";
  if (Array.isArray(value)) return `(list ${value.map((item) => toSchemeExpr(item)).join(" ")})`;
  if (value !== null && typeof value === "object") {
    const pairs: string[] = [];
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined && v !== null) {
        pairs.push(`${JSON.stringify(k)} ${toSchemeExpr(v)}`);
      }
    }
    return `(dict ${pairs.join(" ")})`;
  }
  return '""';
}

function extractContentString(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" && part !== null && typeof (part as { readonly text?: unknown }).text === "string"
          ? (part as { readonly text: string }).text
          : "",
      )
      .filter((t) => t !== "")
      .join("\n");
  }
  return "";
}

function extractBalancedJson(text: string, startIdx: number): Record<string, unknown> | null {
  if (startIdx < 0 || text[startIdx] !== "{") return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed: unknown = JSON.parse(text.slice(startIdx, i + 1));
          if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          return null;
        }
        return null;
      }
    }
  }
  return null;
}

function extractWorkerPayload(messages: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> | null {
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const text = extractContentString(msg.content);
    let idx = text.indexOf("{");
    while (idx !== -1) {
      const candidate = extractBalancedJson(text, idx);
      if (candidate !== null && candidate.version === 1 && typeof candidate.requestId === "string") {
        return candidate;
      }
      idx = text.indexOf("{", idx + 1);
    }
  }
  return null;
}

function extractLastToolContent(messages: ReadonlyArray<Record<string, unknown>>): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role === "tool") {
      return extractContentString(msg.content);
    }
  }
  return "";
}

describe("Plugin storage EnvCapability over PostgreSQL without runtime DDL", () => {
  it("isolates contextual session/project/global KV and offload/tingle cited memory across tenants sharing a virtual workspace path and survives kernel eviction", async () => {
    const shared = getSharedPgliteDriver();
    const harnessIso = await createIsolatedPgliteSchema(shared, "cap_storage");
    onTestFinished(() => harnessIso.cleanup());

    await bootstrapHarnessPostgres({
      driver: shared,
      schema: harnessIso.schema,
      secretsSchema: harnessIso.schema,
    });

    const runtimeDriver = forbidDdlDriver(shared);
    const db = new PostgresKvStore(runtimeDriver, { schema: harnessIso.schema });

    const catalog = await new HostRuntimePluginCatalog({
      includeSeedPackages: true,
      runtimePlugins: { "vfs-plugin": createVfsReadPlugin() },
    }).warm();

    const observedResults: Record<string, unknown> = {};

    const compat = await listenCompat({
      models: [{ id: "m1" }],
      reply: (body) => {
        const rawMessages = typeof body === "object" && body !== null && "messages" in body ? body.messages : undefined;
        const messages = Array.isArray(rawMessages)
          ? rawMessages.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
          : [];
        const sysText = messages
          .filter((m) => m.role === "system" || m.role === "developer")
          .map((m) => extractContentString(m.content))
          .join("\n");
        const hasToolResult = messages.some((m) => m.role === "tool");

        // Delegated `writer` bot session (`offload`)
        if (sysText.includes("canonical memory note gardener")) {
          const userPayload = extractWorkerPayload(messages);
          const callbackId = typeof userPayload?.requestId === "string" ? userPayload.requestId : "";
          if (!hasToolResult && userPayload !== null) {
            const requestId = String(userPayload.requestId ?? "req-writer-1");
            const source = (userPayload.source ?? {}) as {
              workspaceId?: string;
              digest?: string;
              slices?: Array<{ ref: Record<string, unknown> }>;
            };
            const sliceRef = source.slices?.[0]?.ref ?? {};
            const expr = `(json/stringify (storage/memory/commit :requestId ${JSON.stringify(requestId)} :inputDigest ${JSON.stringify(
              source.digest ?? "dig-1",
            )} :episode ${toSchemeExpr({
              requestId,
              workspaceId: source.workspaceId ?? "ws",
              sourceDigest: source.digest ?? "dig-1",
              slices: source.slices ?? [],
            })} :notes (list ${toSchemeExpr({
              slug: "rustfs-s3-backend",
              kind: "decision",
              priority: "high",
              summary: "Tenant Alpha uses RustFS for S3 object storage",
              body: "RustFS provides S3-compatible blob storage when HARNESS_S3_BUCKET is configured.",
              citations: [sliceRef],
              tags: ["s3", "storage"],
            })})))`;
            return {
              content: "Committing cited memory note.",
              finish_reason: "tool_calls",
              tool_calls: [
                {
                  id: "call_writer_commit",
                  type: "function",
                  function: {
                    name: "scheme_repl",
                    arguments: JSON.stringify({ expr, description: "commit memory note" }),
                  },
                },
              ],
            };
          }
          const commitText = extractLastToolContent(messages);
          let parsedCommit: unknown = null;
          try {
            parsedCommit = JSON.parse(commitText);
          } catch {
            parsedCommit = null;
          }
          observedResults.writerCommit = parsedCommit ?? commitText;
          return {
            content: "Settling writer callback.",
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "call_writer_respond",
                type: "function",
                function: {
                  name: "agent__respond",
                  arguments: JSON.stringify({
                    requestId: callbackId,
                    response: JSON.stringify({ kind: "retained", commit: parsedCommit }),
                  }),
                },
              },
            ],
          };
        }

        // Delegated `scout` bot session (`tingle`)
        if (sysText.includes("verified recall scout")) {
          const userPayload = extractWorkerPayload(messages);
          const callbackId = typeof userPayload?.requestId === "string" ? userPayload.requestId : "";
          if (!hasToolResult) {
            const expr = `(let ((pack (storage/memory/find :query "RustFS S3" :limit 5))
                                (roErr (guard (err (#t "readonly-blocked"))
                                         (begin (storage/session/write "illegal" 1) "allowed"))))
                            (json/stringify (dict :pack pack :readonlyCheck roErr)))`;
            return {
              content: "Searching memory via capability.",
              finish_reason: "tool_calls",
              tool_calls: [
                {
                  id: "call_scout_find",
                  type: "function",
                  function: {
                    name: "scheme_repl",
                    arguments: JSON.stringify({ expr, description: "search memory and check readonly" }),
                  },
                },
              ],
            };
          }
          const findText = extractLastToolContent(messages);
          let parsedScout: { pack?: { items?: unknown[] }; readonlyCheck?: string } = {};
          try {
            parsedScout = JSON.parse(findText) as { pack?: { items?: unknown[] }; readonlyCheck?: string };
          } catch {
            parsedScout = {};
          }
          observedResults.scoutCheck = parsedScout;
          const items = parsedScout.pack?.items ?? [];
          const responsePayload =
            items.length > 0
              ? { kind: "hit", pack: parsedScout.pack }
              : { kind: "miss", reason: "no retained facts matched" };
          return {
            content: "Settling scout callback.",
            finish_reason: "tool_calls",
            tool_calls: [
              {
                id: "call_scout_respond",
                type: "function",
                function: {
                  name: "agent__respond",
                  arguments: JSON.stringify({
                    requestId: callbackId,
                    response: JSON.stringify(responsePayload),
                  }),
                },
              },
            ],
          };
        }

        // Foreground sessions driven by explicit prompt markers
        const userPrompts = messages.filter((m) => m.role === "user").map((m) => extractContentString(m.content));
        const latestPrompt = userPrompts.at(-1) ?? "";

        if (latestPrompt.includes("PHASE1_TENANT_A")) {
          const toolMsgs = messages.filter((m) => m.role === "tool");
          if (toolMsgs.length === 0) {
            const expr = `(let ((_s (storage/session/write "draft" (dict :step 1)))
                                (_p (storage/project/write "arch" "event-sourced"))
                                (_g (storage/global/write "org" "alpha-corp")))
              (json/stringify (dict
                :session (storage/session/read "draft")
                :project (storage/project/read "arch")
                :global (storage/global/read "org"))))`;
            return {
              content: "Writing scoped KV and offloading architecture decision.",
              finish_reason: "tool_calls",
              tool_calls: [
                {
                  id: "call_p1_kv",
                  type: "function",
                  function: {
                    name: "scheme_repl",
                    arguments: JSON.stringify({ expr, description: "write contextual storage" }),
                  },
                },
                {
                  id: "call_p1_offload",
                  type: "function",
                  function: {
                    name: "offload",
                    arguments: JSON.stringify({ guidance: "Retain RustFS S3 object storage decision" }),
                  },
                },
              ],
            };
          }
          const p1Text = extractContentString(toolMsgs[0]?.content);
          try {
            observedResults.phase1Kv = JSON.parse(p1Text);
          } catch {
            observedResults.phase1Kv = p1Text;
          }
          return { content: "PHASE1_DONE", finish_reason: "stop" };
        }

        if (latestPrompt.includes("PHASE3_TENANT_A_COLD")) {
          const toolMsgs = messages.filter((m) => m.role === "tool");
          if (toolMsgs.length === 0) {
            const expr = `(json/stringify (dict
              :sessionDraftInNewSession (storage/session/read "draft")
              :projectArch (storage/project/read "arch")
              :globalOrg (storage/global/read "org")))`;
            return {
              content: "Reading cold KV and recalling via tingle.",
              finish_reason: "tool_calls",
              tool_calls: [
                {
                  id: "call_p3_kv",
                  type: "function",
                  function: {
                    name: "scheme_repl",
                    arguments: JSON.stringify({ expr, description: "read cold contextual storage" }),
                  },
                },
                {
                  id: "call_p3_tingle",
                  type: "function",
                  function: {
                    name: "tingle",
                    arguments: JSON.stringify({ prompt: "RustFS S3 object storage" }),
                  },
                },
              ],
            };
          }
          const p3Text = extractContentString(toolMsgs[0]?.content);
          try {
            observedResults.phase3ColdKv = JSON.parse(p3Text);
          } catch {
            observedResults.phase3ColdKv = p3Text;
          }
          observedResults.phase3TingleRaw = extractContentString(toolMsgs[1]?.content);
          return { content: "PHASE3_A_DONE", finish_reason: "stop" };
        }

        if (latestPrompt.includes("PHASE3_TENANT_B_ISOLATED")) {
          const toolMsgs = messages.filter((m) => m.role === "tool");
          if (toolMsgs.length === 0) {
            const expr = `(json/stringify (dict
              :projectArch (storage/project/read "arch")
              :globalOrg (storage/global/read "org")
              :memoryPack (storage/memory/find :query "RustFS S3" :limit 5)))`;
            return {
              content: "Probing tenant B isolation.",
              finish_reason: "tool_calls",
              tool_calls: [
                {
                  id: "call_p3_b_probe",
                  type: "function",
                  function: {
                    name: "scheme_repl",
                    arguments: JSON.stringify({ expr, description: "probe tenant B storage" }),
                  },
                },
              ],
            };
          }
          try {
            const parsedProbe = JSON.parse(extractLastToolContent(messages)) as {
              projectArch?: unknown;
              globalOrg?: unknown;
              memoryPack?: { items?: unknown[] };
            };
            observedResults.tenantBProbe = {
              projectArch: parsedProbe.projectArch,
              globalOrg: parsedProbe.globalOrg,
              memoryItems: parsedProbe.memoryPack?.items ?? null,
            };
          } catch {
            observedResults.tenantBProbe = extractLastToolContent(messages);
          }
          return { content: "PHASE3_B_DONE", finish_reason: "stop" };
        }

        return { content: "ACK", finish_reason: "stop" };
      },
    });
    onTestFinished(() => compat.close());

    const registry = new MultiKernelRegistry({
      db,
      ownsDb: true,
      idleEvictMs: 0,
      egressAllowlist: ["127.0.0.1"],
      ...catalog.kernelOptions(),
    });

    const principals = new Map<string, PortablePrincipal>([
      ["tok-a", { tenantId: "tenant-a", kernelId: "tenant-a:u1", role: "operator", subjectId: "u1" }],
      ["tok-b", { tenantId: "tenant-b", kernelId: "tenant-b:u1", role: "operator", subjectId: "u1" }],
    ]);

    const server = createPortableHarnessServer({
      registry,
      ownsRegistry: true,
      authenticate(req) {
        const auth = req.headers.authorization;
        if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
        return principals.get(auth.slice("Bearer ".length)) ?? null;
      },
    });
    onTestFinished(() => server[Symbol.asyncDispose]());

    const addr = await server.listen(0, "127.0.0.1");
    const sharedVirtualPath = "/virtual/shared-app";

    const setupTenant = async (token: string) => {
      const client = createHarnessClient({ baseUrl: addr.url, token });
      const adopted = await driveFlow(
        client,
        await client.control.connections.create({
          source: { kind: "driver", driver: "openai-compat" },
          name: "Compat",
          settings: { baseUrl: compat.baseUrl },
          secrets: { apiKey: "sk-cap-test" },
        }),
      );
      if (adopted.status !== "done") throw new Error("expected connection adoption");
      await client.control.projects.create({
        projectId: "proj-1",
        workspacePath: sharedVirtualPath,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin", "offload-tingle"],
        pluginConfigs: { "vfs-plugin": { rootLabel: "vfs", files: {} } },
      });
      return { client, connectionId: adopted.result.connectionId };
    };

    const runTurnToMarker = async (
      token: string,
      client: ReturnType<typeof createHarnessClient>,
      connectionId: string,
      sessionId: string,
      prompt: string,
      marker: string,
    ) => {
      await client.runtime.sessions.create({
        sessionId,
        scope: { kind: "project", projectId: "proj-1" },
      });
      await client.runtime.sessions.patchSettings({ sessionId, connectionId, model: "m1" });
      await client.runtime.policy.setMode({ sessionId, mode: "yolo" });
      const ws = await openPlaneWs(`${addr.wsUrl}/session?sessionId=${encodeURIComponent(sessionId)}`, {
        authorization: `Bearer ${token}`,
      });
      ws.sendFrame({
        kind: "shape/subscribe",
        subscriptionId: `sub-${sessionId}`,
        lane: "session_nodes",
        params: { sessionId },
      });
      await waitUntil(() => ws.deltas.some((d) => d.subscriptionId === `sub-${sessionId}`), 5_000, "initial nodes");
      await client.runtime.turns.start({ sessionId, prompt });
      await waitUntil(
        () =>
          ws.deltas.some((d) => d.subscriptionId === `sub-${sessionId}` && JSON.stringify(d.upserts).includes(marker)),
        15_000,
        `turn marker ${marker}`,
      );
      await ws.close();
    };

    const tenantA = await setupTenant("tok-a");
    const tenantB = await setupTenant("tok-b");

    await runTurnToMarker(
      "tok-a",
      tenantA.client,
      tenantA.connectionId,
      "sess-a-1",
      "PHASE1_TENANT_A: Tenant Alpha uses RustFS for S3 object storage.",
      "PHASE1_DONE",
    );

    // Wait for background offload writer to persist its commit row into Postgres.
    await waitUntil(
      () => {
        const wc = observedResults.writerCommit as { kind?: unknown } | undefined;
        return wc?.kind === "retained";
      },
      10_000,
      `background offload writer commit (observed=${JSON.stringify(observedResults)})`,
    );

    const evicted = (await registry.evict("tenant-a:u1", { force: true })) && !registry.has("tenant-a:u1");

    await runTurnToMarker(
      "tok-a",
      tenantA.client,
      tenantA.connectionId,
      "sess-a-2",
      "PHASE3_TENANT_A_COLD: recall S3 decision",
      "PHASE3_A_DONE",
    );

    await runTurnToMarker(
      "tok-b",
      tenantB.client,
      tenantB.connectionId,
      "sess-b-1",
      "PHASE3_TENANT_B_ISOLATED: check isolation",
      "PHASE3_B_DONE",
    );

    const kvTenants = await shared.query<{ readonly tenant_id: string }>(
      `SELECT DISTINCT tenant_id FROM "${harnessIso.schema}"."plugin_kv_entries" ORDER BY tenant_id ASC`,
    );
    const noteTenants = await shared.query<{ readonly tenant_id: string; readonly slug: string }>(
      `SELECT tenant_id, slug FROM "${harnessIso.schema}"."memory_notes" ORDER BY tenant_id ASC, slug ASC`,
    );

    expect({
      evicted,
      phase1Kv: observedResults.phase1Kv,
      writerCommitKind: (observedResults.writerCommit as { kind?: unknown } | undefined)?.kind,
      phase3ColdKv: observedResults.phase3ColdKv,
      scoutReadonlyCheck: (observedResults.scoutCheck as { readonlyCheck?: unknown } | undefined)?.readonlyCheck,
      tingleRecalledRustFs: String(observedResults.phase3TingleRaw ?? "").includes("RustFS"),
      tenantBProbe: observedResults.tenantBProbe,
      dbPartitions: {
        kvTenants: kvTenants.rows.map((r) => r.tenant_id),
        notes: noteTenants.rows,
      },
    }).toEqual({
      evicted: true,
      phase1Kv: {
        session: { step: 1 },
        project: "event-sourced",
        global: "alpha-corp",
      },
      writerCommitKind: "retained",
      phase3ColdKv: {
        sessionDraftInNewSession: false,
        projectArch: "event-sourced",
        globalOrg: "alpha-corp",
      },
      scoutReadonlyCheck: "readonly-blocked",
      tingleRecalledRustFs: true,
      tenantBProbe: {
        projectArch: false,
        globalOrg: false,
        memoryItems: [],
      },
      dbPartitions: {
        kvTenants: ["tenant-a"],
        notes: [{ tenant_id: "tenant-a", slug: "rustfs-s3-backend" }],
      },
    });
  }, 30_000);
});
