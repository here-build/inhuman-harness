import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { AuxiliaryApiDriverConnection } from "../../providers/auxiliary/index.js";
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
              { rfilename: "config.json", size: 18 },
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
    expect(dec.answers.safe).toEqual({ type: "noul", value: true, probability: 0.91 });
  });
});
