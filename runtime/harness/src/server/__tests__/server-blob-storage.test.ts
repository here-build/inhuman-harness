import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createHarnessClient } from "@inhuman.tools/harness-peer/client";
import {
  bootstrapHarnessPostgres,
  PostgresKvStore,
  type PgDriverPort,
  type PgExecutor,
} from "@inhuman.tools/scope-plane/postgres";
import { createIsolatedPgliteSchema, getSharedPgliteDriver } from "@inhuman.tools/scope-plane/pglite";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";

import {
  AsyncCachedBlobBucket,
  createPortableHarnessServer,
  HostRuntimePluginCatalog,
  MultiKernelRegistry,
  S3BlobBucket,
  type PortablePrincipal,
} from "../portable-server.js";
import { listenCompat } from "../testkit/compat-server.js";
import {
  createVfsReadPlugin,
  driveFlow,
  extractVisualIdFromDeltas,
  openPlaneWs,
  waitUntil,
} from "./helpers/portable-e2e.js";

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

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function createFakeS3() {
  const objects = new Map<string, { readonly body: Uint8Array; readonly mime: string }>();
  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const parts = url.pathname.replace(/^\/+/, "").split("/");
    const objectKey = parts.slice(1).map(decodeURIComponent).join("/");

    if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
      const prefix = url.searchParams.get("prefix") ?? "";
      const startAfter = url.searchParams.get("start-after") ?? "";
      const matching = [...objects.keys()]
        .filter((key) => key.startsWith(prefix) && (startAfter === "" || key > startAfter))
        .sort();
      const contentsXml = matching.map((key) => `<Contents><Key>${escapeXml(key)}</Key></Contents>`).join("");
      const xml = `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${escapeXml(parts[0] ?? "")}</Name><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`;
      return new Response(xml, { status: 200, headers: { "content-type": "application/xml" } });
    }
    if (req.method === "PUT") {
      const body = new Uint8Array(await req.arrayBuffer());
      const mime = req.headers.get("content-type") ?? "application/octet-stream";
      objects.set(objectKey, { body, mime });
      return new Response(null, { status: 200 });
    }
    if (req.method === "GET" || req.method === "HEAD") {
      const hit = objects.get(objectKey);
      if (hit === undefined) return new Response(null, { status: 404 });
      return new Response(req.method === "HEAD" ? null : Buffer.from(hit.body), {
        status: 200,
        headers: {
          "content-type": hit.mime,
          "content-length": String(hit.body.byteLength),
        },
      });
    }
    if (req.method === "DELETE") {
      objects.delete(objectKey);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };
  return { objects, fetchImpl };
}

describe("Server contour blob storage backends (Postgres default & S3)", () => {
  it.each(["postgres-default", "s3"] as const)(
    "persists attachments, turn visuals, and externalized blobs across kernel eviction via %s with tenant partitioning and zero local disk writes",
    async (mode) => {
      const canaryDir = mkdtempSync(join(tmpdir(), `harness-blob-canary-${mode}-`));
      onTestFinished(() => rmSync(canaryDir, { recursive: true, force: true }));

      const shared = getSharedPgliteDriver();
      const harnessIso = await createIsolatedPgliteSchema(shared, `blob_${mode.replaceAll("-", "_")}`);
      onTestFinished(() => harnessIso.cleanup());

      await bootstrapHarnessPostgres({
        driver: shared,
        schema: harnessIso.schema,
        secretsSchema: harnessIso.schema,
      });

      const runtimeDriver = forbidDdlDriver(shared);
      const db = new PostgresKvStore(runtimeDriver, { schema: harnessIso.schema });
      const fakeS3 = createFakeS3();
      const s3Caches: AsyncCachedBlobBucket[] = [];

      const compat = await listenCompat({
        models: [{ id: "m1" }],
        reply: () => ({ content: "BLOB_TURN_OK", finish_reason: "stop" }),
      });
      onTestFinished(() => compat.close());

      const catalog = await new HostRuntimePluginCatalog({
        includeSeedPackages: false,
        runtimePlugins: { "vfs-plugin": createVfsReadPlugin() },
      }).warm();

      const registry = new MultiKernelRegistry({
        db,
        ownsDb: true,
        idleEvictMs: 0,
        egressAllowlist: ["127.0.0.1"],
        ...catalog.kernelOptions(),
        ...(mode === "s3"
          ? {
              createBlobBucket: (_kernelId, tenantId) => {
                const cache = new AsyncCachedBlobBucket({
                  remote: new S3BlobBucket({
                    bucket: "harness-blobs",
                    endpoint: "https://s3.example.invalid",
                    region: "us-east-1",
                    accessKeyId: "ak",
                    secretAccessKey: "sk",
                    prefix: tenantId ?? "missing-tenant",
                    fetch: fakeS3.fetchImpl,
                  }),
                  maxCacheBytes: 512,
                });
                s3Caches.push(cache);
                return cache;
              },
            }
          : {}),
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
      onTestFinished(async () => {
        await server[Symbol.asyncDispose]();
        await Promise.allSettled(s3Caches.map((c) => c[Symbol.asyncDispose]()));
      });

      const addr = await server.listen(0, "127.0.0.1");
      const clientA = createHarnessClient({ baseUrl: addr.url, token: "tok-a" });
      const clientB = createHarnessClient({ baseUrl: addr.url, token: "tok-b" });

      const adopted = await driveFlow(
        clientA,
        await clientA.control.connections.create({
          source: { kind: "driver", driver: "openai-compat" },
          name: "Mock OpenAI",
          settings: { baseUrl: compat.baseUrl },
          secrets: { apiKey: "sk-blob-test" },
        }),
      );
      if (adopted.status !== "done") throw new Error("expected connection adoption");

      await clientA.control.projects.create({
        projectId: "proj-a",
        workspacePath: canaryDir,
        kind: "virtual",
        enabledPlugins: ["vfs-plugin"],
        pluginConfigs: { "vfs-plugin": { rootLabel: "vfs-a", files: {} } },
      });
      await clientA.runtime.sessions.create({
        sessionId: "sess-a",
        scope: { kind: "project", projectId: "proj-a" },
      });
      await clientA.runtime.sessions.patchSettings({
        sessionId: "sess-a",
        connectionId: adopted.result.connectionId,
        model: "m1",
      });

      const wsA = await openPlaneWs(`${addr.wsUrl}/session?sessionId=sess-a`, {
        authorization: "Bearer tok-a",
      });
      wsA.sendFrame({
        kind: "shape/subscribe",
        subscriptionId: "nodes-a",
        lane: "session_nodes",
        params: { sessionId: "sess-a" },
      });
      await waitUntil(() => wsA.deltas.some((d) => d.subscriptionId === "nodes-a"), 5_000, "initial session_nodes");

      const pdfBytes = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n", "utf8");
      const uploadedPdf = await clientA.runtime.attachments.upload({
        sessionId: "sess-a",
        file: new File([pdfBytes], "spec.pdf", { type: "application/pdf" }),
      });

      const pngBytes = await sharp({
        create: { width: 2, height: 2, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 1 } },
      })
        .png()
        .toBuffer();

      await clientA.runtime.turns.start({
        sessionId: "sess-a",
        prompt: "Review spec and screenshot",
        attachments: [{ id: uploadedPdf.id }],
        visuals: [{ mime: "image/png", bytesBase64: pngBytes.toString("base64") }],
      });

      await waitUntil(
        () =>
          wsA.deltas.some((d) => d.subscriptionId === "nodes-a" && JSON.stringify(d.upserts).includes("BLOB_TURN_OK")),
        10_000,
        "turn completion",
      );

      for (let i = 0; i < 50; i += 1) {
        const row = await db.get("sessions", "sess-a");
        if (row !== undefined && !row.running) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      const visualId = extractVisualIdFromDeltas(wsA.deltas);
      if (typeof visualId !== "string") throw new TypeError("expected visualId in session_nodes delta");

      const markdownBytes = Buffer.from("# Externalized Artifact\nSurvives kernel eviction.\n", "utf8");
      let blobSha256 = "";
      const leaseA = await registry.acquire("tenant-a:u1");
      try {
        const ref = leaseA.kernel.blobs.write(markdownBytes, "text/markdown");
        blobSha256 = ref.sha256;
        leaseA.kernel.recordSessionBlob("sess-a", blobSha256, markdownBytes.byteLength);
        const sessDoc = await leaseA.kernel.acquireSession("sess-a");
        if (sessDoc !== undefined) await leaseA.kernel.flushSession(sessDoc, { force: true });
      } finally {
        leaseA[Symbol.dispose]();
      }

      await wsA.close();

      // Evict kernel completely from RAM so subsequent reads rehydrate strictly from Postgres / S3.
      const evicted = (await registry.evict("tenant-a:u1", { force: true })) && !registry.has("tenant-a:u1");

      const coldAttachment = await clientA.fetchAsset("sess-a", "attachments", uploadedPdf.id);
      const attachmentEtag = coldAttachment.headers.get("etag") ?? "";
      const coldAttachment304 = await fetch(
        `${addr.url}/assets/sessions/sess-a/attachments/${encodeURIComponent(uploadedPdf.id)}`,
        {
          headers: { authorization: "Bearer tok-a", "if-none-match": attachmentEtag },
        },
      );

      const coldVisual = await clientA.fetchAsset("sess-a", "visuals", visualId);
      const coldBlob = await clientA.fetchAsset("sess-a", "blobs", blobSha256);

      const crossAttachmentStatus = (await clientB.fetchAsset("sess-a", "attachments", uploadedPdf.id)).status;
      const crossVisualStatus = (await clientB.fetchAsset("sess-a", "visuals", visualId)).status;
      const crossBlobStatus = (await clientB.fetchAsset("sess-a", "blobs", blobSha256)).status;

      const pgBlobTenants = await shared.query<{ readonly tenant_id: string }>(
        `SELECT DISTINCT tenant_id FROM "${harnessIso.schema}"."harness_blobs" ORDER BY tenant_id ASC`,
      );

      expect({
        evicted,
        canaryDirEntries: readdirSync(canaryDir),
        coldAttachment: {
          status: coldAttachment.status,
          mime: coldAttachment.headers.get("content-type"),
          bytesMatch: Buffer.from(await coldAttachment.arrayBuffer()).equals(pdfBytes),
          notModifiedStatus: coldAttachment304.status,
        },
        coldVisual: {
          status: coldVisual.status,
          mime: coldVisual.headers.get("content-type"),
          bytesMatch: Buffer.from(await coldVisual.arrayBuffer()).equals(pngBytes),
        },
        coldBlob: {
          status: coldBlob.status,
          mime: coldBlob.headers.get("content-type"),
          body: await coldBlob.text(),
        },
        crossTenant: {
          attachment: crossAttachmentStatus,
          visual: crossVisualStatus,
          blob: crossBlobStatus,
        },
        storagePartition:
          mode === "postgres-default"
            ? { pgTenants: pgBlobTenants.rows.map((r) => r.tenant_id), s3HasTenantPrefix: false }
            : {
                pgTenants: pgBlobTenants.rows.map((r) => r.tenant_id),
                s3HasTenantPrefix:
                  fakeS3.objects.size >= 3 && [...fakeS3.objects.keys()].every((k) => k.startsWith("tenant-a/sha256/")),
              },
      }).toEqual({
        evicted: true,
        canaryDirEntries: [],
        coldAttachment: {
          status: 200,
          mime: "application/pdf",
          bytesMatch: true,
          notModifiedStatus: 304,
        },
        coldVisual: {
          status: 200,
          mime: "image/png",
          bytesMatch: true,
        },
        coldBlob: {
          status: 200,
          mime: "text/markdown",
          body: "# Externalized Artifact\nSurvives kernel eviction.\n",
        },
        crossTenant: {
          attachment: 404,
          visual: 404,
          blob: 404,
        },
        storagePartition:
          mode === "postgres-default"
            ? { pgTenants: ["tenant-a"], s3HasTenantPrefix: false }
            : { pgTenants: [], s3HasTenantPrefix: true },
      });
    },
  );
});
