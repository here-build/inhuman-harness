import { exec } from "@here.build/arrival";
import { describe, expect, it } from "vitest";

import {
  createHarnessPluginStorageCapability,
  createInMemoryPluginStorageBacking,
  harnessPluginStorageCapability,
  InMemoryHarnessPluginStorage,
} from "../index.js";

describe("harness/plugin-storage EnvCapability", () => {
  it("isolates contextual session/project/global KV and cited hybrid memory across tenants and enforces readonly gates", async () => {
    const backing = createInMemoryPluginStorageBacking();
    const tenantA = new InMemoryHarnessPluginStorage({
      backing,
      tenantId: "tenant-a",
      kernelId: "tenant-a:u1",
      workspaceId: "ws-shared",
      sessionId: "sess-1",
      pluginId: "offload-tingle",
    });
    const tenantASession2 = new InMemoryHarnessPluginStorage({
      backing,
      tenantId: "tenant-a",
      kernelId: "tenant-a:u1",
      workspaceId: "ws-shared",
      sessionId: "sess-2",
      pluginId: "offload-tingle",
    });
    const tenantB = new InMemoryHarnessPluginStorage({
      backing,
      tenantId: "tenant-b",
      kernelId: "tenant-b:u1",
      workspaceId: "ws-shared",
      sessionId: "sess-1",
      pluginId: "offload-tingle",
    });

    const runScheme = async (
      code: string,
      storage: InMemoryHarnessPluginStorage,
      readonly = false,
    ): Promise<unknown> => {
      const cap = createHarnessPluginStorageCapability({
        pluginStorage: storage,
        embedQuery: async (q) => ({
          modelId: "emb-1",
          vector: q.includes("postgres") ? [1, 0, 0] : [0, 1, 0],
        }),
        embedDocuments: async (texts) => ({
          modelId: "emb-1",
          vectors: texts.map((t) => (t.toLowerCase().includes("postgres") ? [1, 0, 0] : [0, 1, 0])),
        }),
      });
      const res = await exec(code, {
        capabilities: [cap],
        config: readonly ? { readonly: true, writable: false } : { writable: true },
      });
      return res.at(-1);
    };

    const kvOutcomeA = await runScheme(
      `(begin
         (storage/session/write "draft" (dict :step 1))
         (storage/project/write "conventions" (list "pnpm" "vitest"))
         (storage/global/write "org" "bonsai")
         (dict :session (storage/session/read "draft")
               :project (storage/project/read "conventions")
               :global (storage/global/read "org")
               :keys (storage/project/list)))`,
      tenantA,
    );

    const kvOutcomeASession2 = await runScheme(
      `(dict :session (storage/session/read "draft")
             :project (storage/project/read "conventions")
             :global (storage/global/read "org"))`,
      tenantASession2,
    );

    const kvOutcomeB = await runScheme(
      `(dict :session (storage/session/read "draft")
             :project (storage/project/read "conventions")
             :global (storage/global/read "org"))`,
      tenantB,
    );

    const commitRes = await runScheme(
      `(storage/memory/commit
         :requestId "req-mem-1"
         :inputDigest "dig-mem-1"
         :episode (dict
                    :workspaceId "ws-shared"
                    :sourceDigest "src-dig-1"
                    :slices (list
                              (dict
                                :ref (dict :sessionId "sess-1" :turnId "t-1" :completionId "c-1" :entityId "e-1" :field "response" :start 0 :end 42)
                                :text "Postgres stores default content-addressed blobs."
                                :digest "sl-1")))
         :notes (list
                  (dict
                    :slug "pg-default-blobs"
                    :kind "decision"
                    :priority "high"
                    :summary "Postgres stores default content-addressed blobs."
                    :body "When S3 is omitted, PostgresBlobBucket backs BlobStore."
                    :citations (list (dict :sessionId "sess-1" :turnId "t-1" :completionId "c-1" :entityId "e-1" :field "response" :start 0 :end 42)))))`,
      tenantA,
    );

    const recallA = (await runScheme(`(storage/memory/find :query "postgres blobs" :limit 5)`, tenantA, true)) as {
      items: Array<{ slug: string }>;
    };
    const recallB = (await runScheme(`(storage/memory/find :query "postgres blobs" :limit 5)`, tenantB, true)) as {
      items: Array<{ slug: string }>;
    };

    const configDrivenRes = await exec(`(storage/project/read "conventions")`, {
      capabilities: [harnessPluginStorageCapability],
      config: { pluginStorage: tenantA },
    });
    const configDrivenRead = configDrivenRes.at(-1);

    await expect(runScheme(`(storage/project/write "x" 1)`, tenantA, true)).rejects.toThrow(/readonly/);
    await expect(
      runScheme(`(storage/memory/commit :requestId "r2" :inputDigest "d2" :emptyReason "noop")`, tenantA, true),
    ).rejects.toThrow(/readonly/);

    expect({
      kvOutcomeA,
      kvOutcomeASession2,
      kvOutcomeB,
      commitKind: (commitRes as { kind: string }).kind,
      recallASlugs: recallA.items.map((i) => i.slug),
      recallBSlugs: recallB.items.map((i) => i.slug),
      configDrivenRead,
    }).toEqual({
      kvOutcomeA: {
        session: { step: 1 },
        project: ["pnpm", "vitest"],
        global: "bonsai",
        keys: ["conventions"],
      },
      kvOutcomeASession2: {
        session: false,
        project: ["pnpm", "vitest"],
        global: "bonsai",
      },
      kvOutcomeB: {
        session: false,
        project: false,
        global: false,
      },
      commitKind: "retained",
      recallASlugs: ["pg-default-blobs"],
      recallBSlugs: [],
      configDrivenRead: ["pnpm", "vitest"],
    });
  });
});
