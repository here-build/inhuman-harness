import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AuxiliaryApiDriverConnection, LocalMlDriverConnection } from "../../providers/auxiliary/index.js";
import {
  callDecisionsEndpoint,
  callEmbeddingsEndpoint,
  checkDiskHeadroom,
  downloadHuggingFaceModel,
  ESTIMATED_ML_RUNTIME_BYTES,
  formatTextForEmbedding,
  GIB,
  InsufficientDiskSpaceError,
  MIN_FREE_DISK_BYTES,
  preflightLocalModelInstall,
  probeEndpointModels,
  recommendDecisionModel,
  recommendEmbeddingModels,
  validateLocalModelPath,
} from "../index.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("auxiliary-models catalog & locale/RAM selection", () => {
  it("selects Giga-Embeddings-0826 for Russian across 128GB+, 48GB+, and <48GB tiers while keeping Global in caption", () => {
    const rec128 = recommendEmbeddingModels({ locale: "ru_RU.UTF-8", totalMemBytes: 128 * GIB });
    expect(rec128.tier).toBe("32b");
    expect(rec128.hasRegionalLeaderboard).toBe(true);
    expect(rec128.selected.id).toBe("ai-sage/Giga-Embeddings-instruct-10B-A1.8B-0826");
    expect(rec128.global.id).toBe("microsoft/harrier-oss-v1-27b");
    expect(rec128.caption).toContain("ai-sage/Giga-Embeddings-instruct-10B-A1.8B-0826");
    expect(rec128.caption).toContain("microsoft/harrier-oss-v1-27b");

    const rec64 = recommendEmbeddingModels({ locale: "ru-RU", totalMemBytes: 64 * GIB });
    expect(rec64.tier).toBe("8b");
    expect(rec64.selected.id).toBe("ai-sage/Giga-Embeddings-instruct-3B-0826");
    expect(rec64.global.id).toBe("Qwen/Qwen3-Embedding-8B");
    expect(rec64.caption).toContain("Qwen/Qwen3-Embedding-8B");

    const rec16 = recommendEmbeddingModels({ locale: "ru", totalMemBytes: 16 * GIB });
    expect(rec16.tier).toBe("2b");
    expect(rec16.selected.id).toBe("ai-sage/Giga-Embeddings-instruct-480M-0826");
    expect(rec16.global.id).toBe("microsoft/harrier-oss-v1-0.6b");
  });

  it("falls back to global MTEB(Multilingual, v2) when locale has no regional leaderboard", () => {
    const rec = recommendEmbeddingModels({ locale: "tr-TR", totalMemBytes: 64 * GIB });
    expect(rec.hasRegionalLeaderboard).toBe(false);
    expect(rec.selected.id).toBe("Qwen/Qwen3-Embedding-8B");
    expect(rec.caption).toContain("no dedicated MTEB regional board");
    expect(rec.caption).toContain("Qwen/Qwen3-Embedding-8B");
  });

  it("recommends FRIDA-Decisions-V2-28B-A2.5B at 128GB+ and FRIDA-Decisions-V2-1.8B below 128GB", () => {
    expect(recommendDecisionModel(128 * GIB).selected.id).toBe("ai-forever/FRIDA-Decisions-V2-28B-A2.5B");
    expect(recommendDecisionModel(64 * GIB).selected.id).toBe("ai-forever/FRIDA-Decisions-V2-1.8B");
    expect(recommendDecisionModel(16 * GIB).selected.id).toBe("ai-forever/FRIDA-Decisions-V2-1.8B");
  });

  it("formats query and document prompts per model family", () => {
    expect(formatTextForEmbedding("Qwen/Qwen3-Embedding-8B", "find auth bug", "query")).toContain("Instruct:");
    expect(formatTextForEmbedding("Qwen/Qwen3-Embedding-8B", "doc body", "document")).toBe("doc body");
    expect(formatTextForEmbedding("ai-forever/FRIDA-Embeddings-V2-2B", "doc body", "document", "Auth")).toBe(
      "title: Auth | text: doc body",
    );
  });
});

describe("4 GiB free disk space guardrail", () => {
  it("refuses installation when projected free disk space after install is below 4 GiB", () => {
    expect(MIN_FREE_DISK_BYTES).toBe(4 * GIB);

    const refused = checkDiskHeadroom({
      targetPath: tmpdir(),
      requiredBytes: 6 * GIB,
      availableBytesOverride: 9.5 * GIB, // leaves 3.5 GiB < 4 GiB floor
      allowDisableVectors: true,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("disk/insufficient-headroom");
      expect(refused.shortfallBytes).toBe(0.5 * GIB);
      expect(refused.actions.map((a) => a.action)).toContain("disable-vectors");
      expect(refused.actions.map((a) => a.action)).toContain("connect-api");
    }

    const allowed = checkDiskHeadroom({
      targetPath: tmpdir(),
      requiredBytes: 6 * GIB,
      availableBytesOverride: 10 * GIB, // leaves exactly 4.0 GiB
    });
    expect(allowed.ok).toBe(true);
  });

  it("enforces runtime + missing model shard bytes in preflight and downloadHuggingFaceModel", async () => {
    const root = makeTempDir("aux-disk-");
    const modelsRoot = join(root, "models");
    const runtimeRoot = join(root, "runtime");

    const shardBytes = Buffer.from("safetensors-mock-payload");
    const shardSha = createHash("sha256").update(shardBytes).digest("hex");

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/models/")) {
        return new Response(
          JSON.stringify({
            siblings: [
              { rfilename: "config.json", size: '{"model_type":"qwen3"}'.length },
              {
                rfilename: "model.safetensors",
                size: shardBytes.length,
                lfs: { size: shardBytes.length, oid: shardSha },
              },
              { rfilename: "ignored.gguf", size: 999_999_999 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/config.json")) {
        return new Response('{"model_type":"qwen3"}', { status: 200 });
      }
      return new Response(shardBytes, { status: 200 });
    };

    const failPreflight = await preflightLocalModelInstall({
      modelsRoot,
      runtimeRoot,
      repoIds: ["org/tiny-embed"],
      fetchImpl: mockFetch,
      availableBytesOverride: ESTIMATED_ML_RUNTIME_BYTES + 4 * GIB - 1024,
    });
    expect(failPreflight.ok).toBe(false);

    await expect(
      downloadHuggingFaceModel({
        repoId: "org/tiny-embed",
        modelsRoot,
        fetchImpl: mockFetch,
        availableBytesOverride: 4 * GIB - 1,
      }),
    ).rejects.toBeInstanceOf(InsufficientDiskSpaceError);

    const downloaded = await downloadHuggingFaceModel({
      repoId: "org/tiny-embed",
      modelsRoot,
      fetchImpl: mockFetch,
      availableBytesOverride: 12 * GIB,
    });
    expect(downloaded.downloadedBytes).toBeGreaterThan(0);
    expect(validateLocalModelPath(downloaded.modelDir).ok).toBe(true);
  });

  it("validates local checkpoint directory requires config.json + .safetensors", () => {
    const dir = makeTempDir("aux-local-");
    expect(validateLocalModelPath(dir).ok).toBe(false);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.json"), "{}");
    expect(validateLocalModelPath(dir).ok).toBe(false);
    writeFileSync(join(dir, "model.safetensors"), "weights");
    expect(validateLocalModelPath(dir).ok).toBe(true);
  });
});

describe("API endpoint model auto-selection & protocol", () => {
  it("auto-selects model without prompting when /models returns exactly one model", async () => {
    const probeSingle = await probeEndpointModels({
      baseUrl: "http://127.0.0.1:19999/v1",
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ id: "ai-forever/FRIDA-Decisions-V2-28B-A2.5B" }] }), {
          status: 200,
        }),
    });
    expect(probeSingle.autoSelectedModel).toBe("ai-forever/FRIDA-Decisions-V2-28B-A2.5B");

    const promptsSeen: string[] = [];
    const origFetch = AuxiliaryApiDriverConnection.probeFetch;
    AuxiliaryApiDriverConnection.probeFetch = async () =>
      new Response(JSON.stringify({ data: [{ id: "Qwen/Qwen3-Embedding-8B" }] }), { status: 200 });
    try {
      const bags = await AuxiliaryApiDriverConnection.adopt(
        {
          name: "my-vllm",
          settings: { baseUrl: "http://127.0.0.1:8000/v1" },
          secrets: {},
        },
        async (step) => {
          promptsSeen.push(step.title ?? "");
          return { kind: "dismiss" };
        },
      );
      expect(promptsSeen).toEqual([]);
      expect(bags.settings?.model).toBe("Qwen/Qwen3-Embedding-8B");
    } finally {
      AuxiliaryApiDriverConnection.probeFetch = origFetch;
    }
  });

  it("prompts model selection when /models returns multiple models", async () => {
    const origFetch = AuxiliaryApiDriverConnection.probeFetch;
    AuxiliaryApiDriverConnection.probeFetch = async () =>
      new Response(JSON.stringify({ data: [{ id: "model-a" }, { id: "model-b" }] }), { status: 200 });
    try {
      const bags = await AuxiliaryApiDriverConnection.adopt(
        {
          name: "multi-vllm",
          settings: { baseUrl: "http://127.0.0.1:8000/v1" },
          secrets: {},
        },
        async (step) => {
          if (step.kind === "input") return { kind: "text", input: "model-b" };
          return { kind: "dismiss" };
        },
      );
      expect(bags.settings?.model).toBe("model-b");
    } finally {
      AuxiliaryApiDriverConnection.probeFetch = origFetch;
    }
  });

  it("normalizes /embeddings vectors with MRL slicing and falls back from /decisions 404 to /chat/completions", async () => {
    const emb = await callEmbeddingsEndpoint({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "Qwen/Qwen3-Embedding-8B",
      inputs: ["hello"],
      purpose: "query",
      dimensions: 2,
      fetchImpl: async () =>
        new Response(JSON.stringify({ data: [{ index: 0, embedding: [3, 4, 12, 99] }] }), { status: 200 }),
    });
    expect(emb.dimensions).toBe(2);
    expect(emb.vectors[0]?.[0]).toBeCloseTo(0.6, 5);
    expect(emb.vectors[0]?.[1]).toBeCloseTo(0.8, 5);

    const dec = await callDecisionsEndpoint({
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "cheap-judge",
      state: "Tool rm -rf /tmp/build",
      questions: { safe: { type: "noul", instructions: "Is this command safe?" } },
      fetchImpl: async (url) => {
        if (String(url).endsWith("/decisions")) return new Response("not found", { status: 404 });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    answers: { safe: { type: "noul", value: true, probability: 0.91 } },
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });
    expect(dec.answers.safe).toEqual({
      type: "noul",
      noul: true,
      probabilities: { true: 0.91, false: 0.09 },
      confidence: 0.91,
    });
  });
});

describe("background weights download: resume, single-flight, non-blocking adopt", () => {
  const shardBytes = Buffer.from("safetensors-mock-payload");
  const shardSha = createHash("sha256").update(shardBytes).digest("hex");
  const configBody = '{"model_type":"qwen3"}';

  function manifestResponse(): Response {
    return new Response(
      JSON.stringify({
        siblings: [
          { rfilename: "config.json", size: configBody.length },
          { rfilename: "model.safetensors", size: shardBytes.length, lfs: { size: shardBytes.length, oid: shardSha } },
        ],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  it("resumes an interrupted shard transfer via Range instead of restarting", async () => {
    const modelsRoot = makeTempDir("aux-resume-");
    const half = 12;
    const rangeSeen: string[] = [];
    let shardAttempt = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/api/models/")) return manifestResponse();
      if (url.endsWith("/config.json")) return new Response(configBody, { status: 200 });
      shardAttempt += 1;
      const range = new Headers(init?.headers).get("Range");
      if (range !== null) rangeSeen.push(range);
      if (shardAttempt === 1) {
        // First attempt dies mid-shard after `half` bytes; the delay lets the
        // write stream flush them to disk before the error, like a real socket reset.
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(shardBytes.subarray(0, half)));
            setTimeout(() => controller.error(new Error("connection reset")), 20);
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (range === `bytes=${half}-`) {
        return new Response(new Uint8Array(shardBytes.subarray(half)), { status: 206 });
      }
      return new Response(new Uint8Array(shardBytes), { status: 200 });
    };

    await expect(
      downloadHuggingFaceModel({
        repoId: "org/tiny-embed",
        modelsRoot,
        fetchImpl: mockFetch,
        availableBytesOverride: 12 * GIB,
      }),
    ).rejects.toThrow("connection reset");
    const partFile = join(modelsRoot, "org--tiny-embed", "model.safetensors.part");
    expect(existsSync(partFile)).toBe(true);
    expect(readFileSync(partFile).length).toBe(half);

    const downloaded = await downloadHuggingFaceModel({
      repoId: "org/tiny-embed",
      modelsRoot,
      fetchImpl: mockFetch,
      availableBytesOverride: 12 * GIB,
    });
    expect(rangeSeen).toEqual([`bytes=${half}-`]);
    expect(readFileSync(join(downloaded.modelDir, "model.safetensors")).equals(shardBytes)).toBe(true);
  });

  it("restarts a shard cleanly when the server ignores Range (200 instead of 206)", async () => {
    const modelsRoot = makeTempDir("aux-no-range-");
    const dir = join(modelsRoot, "org--tiny-embed");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "model.safetensors.part"), shardBytes.subarray(0, 12));
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/models/")) return manifestResponse();
      if (url.endsWith("/config.json")) return new Response(configBody, { status: 200 });
      return new Response(new Uint8Array(shardBytes), { status: 200 });
    };
    const downloaded = await downloadHuggingFaceModel({
      repoId: "org/tiny-embed",
      modelsRoot,
      fetchImpl: mockFetch,
      availableBytesOverride: 12 * GIB,
    });
    expect(readFileSync(join(downloaded.modelDir, "model.safetensors")).equals(shardBytes)).toBe(true);
  });

  it("single-flights concurrent downloads of the same repo into one fetch sequence", async () => {
    const modelsRoot = makeTempDir("aux-single-");
    let shardFetches = 0;
    let manifestFetches = 0;
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/models/")) {
        manifestFetches += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return manifestResponse();
      }
      if (url.endsWith("/config.json")) return new Response(configBody, { status: 200 });
      shardFetches += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(new Uint8Array(shardBytes), { status: 200 });
    };
    const options = { repoId: "org/tiny-embed", modelsRoot, fetchImpl: mockFetch, availableBytesOverride: 12 * GIB };
    const [a, b] = await Promise.all([downloadHuggingFaceModel(options), downloadHuggingFaceModel(options)]);
    expect(a.modelDir).toBe(b.modelDir);
    expect(manifestFetches).toBe(1);
    expect(shardFetches).toBe(1);
  });

  it("adopt returns immediately without fetching weights; bootstrap downloads in the background and embed refuses until ready", async () => {
    const root = makeTempDir("aux-bg-");
    const modelsRoot = join(root, "models");
    const runtimeRoot = join(root, "runtime");
    mkdirSync(runtimeRoot, { recursive: true });
    writeFileSync(join(runtimeRoot, ".ready"), "test\n");

    const origGlobalFetch = globalThis.fetch;
    const origDownloadFetch = LocalMlDriverConnection.downloadFetch;
    const resolveFetches: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("/api/models/")) return manifestResponse();
      resolveFetches.push(url);
      throw new Error(`adopt must not fetch weights: ${url}`);
    }) as typeof fetch;

    let releaseShard!: () => void;
    const shardGate = new Promise<void>((resolve) => {
      releaseShard = resolve;
    });
    LocalMlDriverConnection.downloadFetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes("/api/models/")) return manifestResponse();
      if (url.endsWith("/config.json")) return new Response(configBody, { status: 200 });
      await shardGate;
      return new Response(new Uint8Array(shardBytes), { status: 200 });
    }) as typeof fetch;

    try {
      const bags = await LocalMlDriverConnection.adopt(
        { name: "", settings: { source: "hf", model: "org/tiny-embed", modelsRoot, runtimeRoot }, secrets: {} },
        async () => ({ kind: "dismiss" }),
      );
      expect(resolveFetches).toEqual([]);
      expect(bags.settings?.localPath).toBe(join(modelsRoot, "org--tiny-embed"));

      const conn = new LocalMlDriverConnection("local-ml-test", bags.settings, {});
      await conn.bootstrap();
      expect(conn.state.download?.phase).toBe("downloading");
      await expect(conn.embed({ model: "", inputs: ["hello"] })).rejects.toThrow("LOCAL_ML_MODEL_DOWNLOADING");

      releaseShard();
      await vi.waitFor(() => expect(conn.state.download?.phase).toBe("ready"));
      expect(readFileSync(join(modelsRoot, "org--tiny-embed", "model.safetensors")).equals(shardBytes)).toBe(true);
    } finally {
      globalThis.fetch = origGlobalFetch;
      LocalMlDriverConnection.downloadFetch = origDownloadFetch;
    }
  });
});
