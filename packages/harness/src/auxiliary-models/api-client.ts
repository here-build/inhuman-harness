/**
 * Remote & local HTTP client helpers for `/v1/models`, `/v1/embeddings`, and `/v1/decisions`
 * — including single-model auto-selection when an endpoint exposes exactly one model.
 */
import type {
  DecisionAnswer,
  DecisionCapabilities,
  DecisionProtocol,
  DecisionQuestion,
  EmbedPurpose,
  EmbedResult,
} from "@inhuman.tools/harness-provider-sdk";

import { formatTextForEmbedding } from "./catalog.js";
import {
  buildDecisionCapabilities,
  executeDecisionRequest,
  resolveKnownDecisionCapabilities,
} from "./decision-protocol.js";

export type EndpointModelsProbe = {
  readonly models: readonly string[];
  /** Populated automatically when the endpoint reports exactly one available model. */
  readonly autoSelectedModel: string | null;
};

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, "");
}

function authHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (apiKey !== undefined && apiKey.trim() !== "") {
    headers.Authorization = `Bearer ${apiKey.trim()}`;
  }
  return headers;
}

export async function probeEndpointModels(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<EndpointModelsProbe> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeBaseUrl(options.baseUrl);
  const res = await fetchFn(`${base}/models`, {
    method: "GET",
    headers: authHeaders(options.apiKey),
    signal: options.signal,
  });
  if (!res.ok) {
    throw new Error(`GET ${base}/models failed with HTTP ${res.status}`);
  }
  const body = (await res.json()) as {
    data?: Array<{ id?: unknown }>;
    models?: Array<{ id?: unknown; name?: unknown } | string>;
  };
  const ids: string[] = [];
  for (const row of body.data ?? []) {
    if (typeof row?.id === "string" && row.id.trim() !== "") ids.push(row.id.trim());
  }
  if (ids.length === 0 && Array.isArray(body.models)) {
    for (const row of body.models) {
      if (typeof row === "string" && row.trim() !== "") ids.push(row.trim());
      else if (row != null && typeof row === "object") {
        const candidate = typeof row.id === "string" ? row.id : typeof row.name === "string" ? row.name : "";
        if (candidate.trim() !== "") ids.push(candidate.trim());
      }
    }
  }
  const unique = [...new Set(ids)];
  return {
    models: unique,
    autoSelectedModel: unique.length === 1 ? unique[0]! : null,
  };
}

export function sliceAndNormalizeVector(vector: readonly number[], targetDimensions?: number): number[] {
  const sliced =
    targetDimensions !== undefined && targetDimensions > 0 && targetDimensions < vector.length
      ? vector.slice(0, targetDimensions)
      : [...vector];
  let normSq = 0;
  for (const val of sliced) normSq += val * val;
  if (normSq <= 0) return sliced;
  const inv = 1 / Math.sqrt(normSq);
  return sliced.map((val) => val * inv);
}

export async function callEmbeddingsEndpoint(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly inputs: readonly string[];
  readonly purpose?: EmbedPurpose;
  readonly dimensions?: number;
  readonly applyModelFormatting?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<EmbedResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeBaseUrl(options.baseUrl);
  const purpose = options.purpose ?? "document";
  const formattedInputs =
    options.applyModelFormatting === false
      ? [...options.inputs]
      : options.inputs.map((text) => formatTextForEmbedding(options.model, text, purpose));

  const payload: Record<string, unknown> = {
    model: options.model,
    input: formattedInputs,
  };
  if (options.dimensions !== undefined && options.dimensions > 0) {
    payload.dimensions = options.dimensions;
  }

  const res = await fetchFn(`${base}/embeddings`, {
    method: "POST",
    headers: authHeaders(options.apiKey),
    body: JSON.stringify(payload),
    signal: options.signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `POST ${base}/embeddings failed with HTTP ${res.status}${detail ? `: ${detail.slice(0, 240)}` : ""}`,
    );
  }
  const body = (await res.json()) as {
    model?: unknown;
    data?: Array<{ index?: number; embedding?: number[] }>;
    vectors?: number[][];
  };

  let rawVectors: number[][];
  if (Array.isArray(body.data)) {
    const sorted = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    rawVectors = sorted.map((item) => {
      if (!Array.isArray(item.embedding)) throw new TypeError("Invalid embedding entry in response");
      return item.embedding;
    });
  } else if (Array.isArray(body.vectors)) {
    rawVectors = body.vectors;
  } else {
    throw new Error("Embeddings response did not contain data[] or vectors[]");
  }

  const vectors = rawVectors.map((vec) => sliceAndNormalizeVector(vec, options.dimensions));
  const dimensions = vectors[0]?.length ?? options.dimensions ?? 0;
  return {
    vectors,
    dimensions,
    model: typeof body.model === "string" && body.model !== "" ? body.model : options.model,
  };
}

export async function callDecisionsEndpoint(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly capabilities?: DecisionCapabilities;
  readonly protocol?: DecisionProtocol;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<{ readonly answers: Readonly<Record<string, DecisionAnswer>>; readonly model: string }> {
  const capabilities =
    options.capabilities ??
    (options.protocol !== undefined
      ? buildDecisionCapabilities(options.baseUrl, options.protocol)
      : resolveKnownDecisionCapabilities(options.baseUrl) ??
        buildDecisionCapabilities(options.baseUrl, "jev", `${normalizeBaseUrl(options.baseUrl)}/decisions`));

  return executeDecisionRequest({
    capabilities,
    baseUrl: options.baseUrl,
    apiKey: options.apiKey,
    headers: options.headers,
    model: options.model,
    state: options.state,
    images: options.images,
    questions: options.questions,
    fetchImpl: options.fetchImpl,
    signal: options.signal,
  });
}
