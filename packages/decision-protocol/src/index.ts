/**
 * Multi-protocol Decision Model detection and wire adapters.
 *
 * Supported wire protocols:
 * - `jev`: TypeSafe Jev / SystemOne (`POST /v1/systemone` or `/v1/decisions` — also OpenRouter, Venice, Cloudflare Clef, Microsoft Foundry, vLLM, SGLang, LocalAI, LiteLLM)
 * - `openai-decisions`: OpenAI Decisions API (`POST /v1/decisions` with `input`, `questions[]`, `predicate`)
 * - `gemini-decisions`: Gemini Decisions API (`POST /v1beta/decisions` with `x-goog-api-key`, `input`, `legend`)
 * - `levanto-sage`: Levanto Sage Native API (`POST /decide/batch` with `content`, `kind: yesno|choice|scale|sort`)
 * - `chat-completions`: Simulated structured JSON fallback over `POST /chat/completions`
 */
export const DECISION_PROTOCOLS = [
  "jev",
  "openai-decisions",
  "gemini-decisions",
  "levanto-sage",
  "chat-completions",
] as const;

export type DecisionProtocol = (typeof DECISION_PROTOCOLS)[number];

export const DECISION_FEATURES = ["noul", "choice", "score", "ranking", "images", "batch"] as const;

export type DecisionFeature = (typeof DECISION_FEATURES)[number];

export type DecisionCapabilities = {
  readonly protocol: DecisionProtocol;
  readonly endpointUrl: string;
  readonly native: boolean;
  readonly features: readonly DecisionFeature[];
};

export type DecisionQuestion =
  | {
      readonly type: "choice";
      readonly instructions: string;
      readonly criteria: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "noul";
      readonly instructions: string;
    }
  | {
      readonly type: "score";
      readonly instructions: string;
      readonly levels: readonly (string | number)[];
    }
  | {
      readonly type: "ranking";
      readonly instructions: string;
      readonly candidates: readonly string[];
    };

export type DecisionAnswer =
  | {
      readonly type: "choice";
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence: number;
    }
  | {
      readonly type: "noul";
      readonly noul: boolean;
      readonly probabilities: { readonly true: number; readonly false: number };
      readonly confidence: number;
    }
  | {
      readonly type: "score";
      readonly score: number;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence: number;
    }
  | {
      readonly type: "ranking";
      readonly scores: readonly number[];
    };

export type DecisionResult = {
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  readonly model: string;
};

export function defaultBaseUrlForProtocol(protocol: DecisionProtocol): string | undefined {
  switch (protocol) {
    case "jev":
      return "https://api.typesafe.ai/v1";
    case "openai-decisions":
      return "https://api.openai.com/v1";
    case "gemini-decisions":
      return "https://generativelanguage.googleapis.com/v1beta/openai";
    case "levanto-sage":
      return "https://sage.levanto.ai";
    case "chat-completions":
      return undefined;
  }
}

export function defaultModelForProtocol(protocol: DecisionProtocol): string {
  switch (protocol) {
    case "jev":
      return "jev-latest";
    case "openai-decisions":
      return "gpt-6-luna";
    case "gemini-decisions":
      return "gemini-decision-1";
    case "levanto-sage":
      return "sage-2";
    case "chat-completions":
      return "";
  }
}

const FEATURES_BY_PROTOCOL: Readonly<Record<DecisionProtocol, readonly DecisionFeature[]>> = {
  jev: ["noul", "choice", "score", "images", "batch"],
  "openai-decisions": ["noul", "choice", "score", "images", "batch"],
  "gemini-decisions": ["noul", "choice", "score", "images", "batch"],
  "levanto-sage": ["noul", "choice", "score", "ranking", "images", "batch"],
  "chat-completions": ["noul", "choice", "score", "ranking"],
};

export function decisionFeaturesFor(protocol: DecisionProtocol): readonly DecisionFeature[] {
  return FEATURES_BY_PROTOCOL[protocol];
}

function normalizeBaseUrl(rawUrl: string): string {
  return rawUrl.trim().replace(/\/+$/, "");
}

function parseUrl(rawUrl: string): URL | undefined {
  try {
    return new URL(rawUrl);
  } catch {
    return undefined;
  }
}

function resolveEndpointUrl(baseUrl: string, protocol: DecisionProtocol): string {
  const base = normalizeBaseUrl(baseUrl);
  const parsed = parseUrl(base);
  const host = parsed?.hostname.toLowerCase() ?? "";
  switch (protocol) {
    case "jev": {
      if (host === "api.typesafe.ai" || host === "api.levanto.ai" || host === "cloud-api.near.ai") {
        return base.endsWith("/v1") ? `${base}/systemone` : `${parsed?.origin ?? base}/v1/systemone`;
      }
      if (host.endsWith(".inference.ai.azure.com") || host.endsWith(".services.ai.azure.com")) {
        return `${base}/systemone`;
      }
      return `${base}/decisions`;
    }
    case "openai-decisions":
      return `${base}/decisions`;
    case "gemini-decisions":
      if (parsed !== undefined) {
        return `${parsed.origin}/v1beta/decisions`;
      }
      return `${base.replace(/\/openai$/, "")}/decisions`;
    case "levanto-sage":
      if (parsed !== undefined && host === "sage.levanto.ai") {
        return `${parsed.origin}/decide/batch`;
      }
      return `${base}/decide/batch`;
    case "chat-completions":
      return `${base}/chat/completions`;
  }
}

export function buildDecisionCapabilities(
  baseUrl: string,
  protocol: DecisionProtocol,
  endpointUrl?: string,
): DecisionCapabilities {
  return {
    protocol,
    endpointUrl: endpointUrl ?? resolveEndpointUrl(baseUrl, protocol),
    native: protocol !== "chat-completions",
    features: decisionFeaturesFor(protocol),
  };
}

/**
 * Zero-network protocol resolution for well-known provider hosts.
 * Returns `undefined` for unknown/custom hosts so callers can optionally probe.
 */
export function resolveKnownDecisionCapabilities(baseUrl: string): DecisionCapabilities | undefined {
  const parsed = parseUrl(normalizeBaseUrl(baseUrl));
  if (parsed === undefined) return undefined;
  const host = parsed.hostname.toLowerCase();

  if (host === "api.openai.com") {
    return buildDecisionCapabilities(baseUrl, "openai-decisions");
  }
  if (host === "openrouter.ai" || host === "api.venice.ai") {
    return buildDecisionCapabilities(baseUrl, "jev", `${normalizeBaseUrl(baseUrl)}/decisions`);
  }
  if (
    host === "api.typesafe.ai" ||
    host === "api.levanto.ai" ||
    host === "cloud-api.near.ai" ||
    host.endsWith(".inference.ai.azure.com") ||
    host.endsWith(".services.ai.azure.com")
  ) {
    return buildDecisionCapabilities(baseUrl, "jev");
  }
  if (host === "generativelanguage.googleapis.com") {
    return buildDecisionCapabilities(baseUrl, "gemini-decisions");
  }
  if (host === "sage.levanto.ai") {
    return buildDecisionCapabilities(baseUrl, "levanto-sage");
  }
  return undefined;
}

function buildHeaders(
  apiKey?: string,
  extra?: Readonly<Record<string, string>>,
  authStyle: "bearer" | "google" = "bearer",
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...(extra ?? {}),
  };
  const trimmed = apiKey?.trim();
  if (trimmed !== undefined && trimmed !== "") {
    if (authStyle === "google") {
      headers["x-goog-api-key"] = trimmed;
    } else if (headers.Authorization === undefined && headers.authorization === undefined) {
      headers.Authorization = `Bearer ${trimmed}`;
    }
  }
  return headers;
}

async function probeEmptyPost(
  url: string,
  headers: Record<string, string>,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<{ readonly status: number; readonly body: string } | null> {
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers,
      body: "{}",
      signal,
    });
    const body = await res.text().catch(() => "");
    return { status: res.status, body };
  } catch {
    return null;
  }
}

function isValidationStatus(status: number): boolean {
  return status === 400 || status === 422;
}

/**
 * Detects which decision protocol an endpoint supports without making billable
 * inference calls:
 * 1. Explicit `preferredProtocol` override (when not `"auto"`).
 * 2. Zero-network well-known host map (OpenAI, OpenRouter, TypeSafe, Venice, Gemini, Levanto, Azure).
 * 3. Non-billable empty-body `POST {}` validation probes on `/systemone`, `/decisions`, `/decide/batch`.
 * 4. Clean fallback to `chat-completions` (`native: false`).
 */
export async function probeDecisionCapabilities(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly preferredProtocol?: DecisionProtocol | "auto";
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly probeUnknown?: boolean;
}): Promise<DecisionCapabilities> {
  if (options.preferredProtocol !== undefined && options.preferredProtocol !== "auto") {
    return buildDecisionCapabilities(options.baseUrl, options.preferredProtocol);
  }

  const known = resolveKnownDecisionCapabilities(options.baseUrl);
  if (known !== undefined) return known;

  if (options.probeUnknown === false) {
    return buildDecisionCapabilities(options.baseUrl, "chat-completions");
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeBaseUrl(options.baseUrl);
  const headers = buildHeaders(options.apiKey, options.headers);

  const systemOneUrl = `${base}/systemone`;
  const sysProbe = await probeEmptyPost(systemOneUrl, headers, fetchFn, options.signal);
  if (sysProbe !== null && isValidationStatus(sysProbe.status)) {
    return buildDecisionCapabilities(base, "jev", systemOneUrl);
  }

  const decisionsUrl = `${base}/decisions`;
  const decProbe = await probeEmptyPost(decisionsUrl, headers, fetchFn, options.signal);
  if (decProbe !== null && isValidationStatus(decProbe.status)) {
    const lower = decProbe.body.toLowerCase();
    const looksOpenAi =
      (lower.includes("input") || lower.includes("predicate")) && !lower.includes("state") && !lower.includes("noul");
    return buildDecisionCapabilities(base, looksOpenAi ? "openai-decisions" : "jev", decisionsUrl);
  }

  const sageUrl = `${base}/decide/batch`;
  const sageProbe = await probeEmptyPost(sageUrl, headers, fetchFn, options.signal);
  if (sageProbe !== null && isValidationStatus(sageProbe.status)) {
    const lower = sageProbe.body.toLowerCase();
    if (lower.includes("requests") || lower.includes("content")) {
      return buildDecisionCapabilities(base, "levanto-sage", sageUrl);
    }
  }

  return buildDecisionCapabilities(base, "chat-completions");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampProb(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

function complementProb(p: number): number {
  return clampProb(Number((1 - p).toPrecision(12)));
}

function numericMap(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!isRecord(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

/** Normalizes provider-specific answer payloads into canonical `DecisionAnswer`. */
export function normalizeDecisionAnswer(question: DecisionQuestion, raw: unknown): DecisionAnswer | undefined {
  if (!isRecord(raw)) return undefined;

  switch (question.type) {
    case "noul": {
      if (typeof raw.noul === "number" && Number.isFinite(raw.noul)) {
        const pTrue = clampProb(raw.noul);
        const pFalse = complementProb(pTrue);
        const confidence = typeof raw.confidence === "number" ? clampProb(raw.confidence) : Math.max(pTrue, pFalse);
        return {
          type: "noul",
          noul: pTrue >= 0.5,
          probabilities: { true: pTrue, false: pFalse },
          confidence,
        };
      }
      const probs = numericMap(raw.probabilities);
      if (typeof raw.noul === "boolean") {
        const pTrue =
          typeof probs.true === "number"
            ? clampProb(probs.true)
            : typeof raw.probability === "number"
              ? raw.noul
                ? clampProb(raw.probability)
                : complementProb(raw.probability)
              : raw.noul
                ? 1
                : 0;
        const pFalse = typeof probs.false === "number" ? clampProb(probs.false) : complementProb(pTrue);
        const confidence = typeof raw.confidence === "number" ? clampProb(raw.confidence) : Math.max(pTrue, pFalse);
        return { type: "noul", noul: raw.noul, probabilities: { true: pTrue, false: pFalse }, confidence };
      }
      if (typeof raw.probability === "number" && Number.isFinite(raw.probability)) {
        const rawAns = raw.answer ?? raw.value;
        let boolVal: boolean;
        let pTrue: number;
        if (rawAns === true || rawAns === "yes") {
          boolVal = true;
          pTrue = clampProb(raw.probability);
        } else if (rawAns === false || rawAns === "no") {
          boolVal = false;
          pTrue =
            typeof probs.true === "number" ? clampProb(probs.true) : complementProb(raw.probability);
        } else {
          // OpenAI predicate / bare probability = P(true)
          pTrue = clampProb(raw.probability);
          boolVal = pTrue >= 0.5;
        }
        const pFalse = typeof probs.false === "number" ? clampProb(probs.false) : complementProb(pTrue);
        return {
          type: "noul",
          noul: boolVal,
          probabilities: { true: pTrue, false: pFalse },
          confidence: typeof raw.confidence === "number" ? clampProb(raw.confidence) : Math.max(pTrue, pFalse),
        };
      }
      if (typeof raw.value === "number" && Number.isFinite(raw.value)) {
        const pTrue = clampProb(raw.value);
        const pFalse = complementProb(pTrue);
        return {
          type: "noul",
          noul: pTrue >= 0.5,
          probabilities: { true: pTrue, false: pFalse },
          confidence: Math.max(pTrue, pFalse),
        };
      }
      return undefined;
    }

    case "choice": {
      const picked =
        typeof raw.choice === "string"
          ? raw.choice
          : typeof raw.answer === "string"
            ? raw.answer
            : typeof raw.selected === "string"
              ? raw.selected
              : typeof raw.chosen === "string"
                ? raw.chosen
                : undefined;
      if (picked === undefined) return undefined;
      const probabilities = numericMap(raw.probabilities);
      const prob = typeof raw.probability === "number" ? clampProb(raw.probability) : undefined;
      if (Object.keys(probabilities).length === 0 && prob !== undefined) {
        probabilities[picked] = prob;
      }
      const confidence =
        typeof raw.confidence === "number"
          ? clampProb(raw.confidence)
          : (prob ?? probabilities[picked] ?? 1);
      return { type: "choice", choice: picked, probabilities, confidence };
    }

    case "score": {
      const rawScore = raw.score ?? raw.expectation;
      let scoreNum: number | undefined;
      if (typeof rawScore === "number" && Number.isFinite(rawScore)) {
        scoreNum = rawScore;
      } else if (typeof rawScore === "string" && rawScore.trim() !== "") {
        const parsed = Number(rawScore);
        if (Number.isFinite(parsed)) {
          scoreNum = parsed;
        } else {
          const idx = question.levels.findIndex((lvl) => String(lvl) === rawScore);
          if (idx >= 0) scoreNum = idx;
        }
      }
      if (scoreNum === undefined) return undefined;
      const probabilities = numericMap(raw.probabilities);
      const confidence =
        typeof raw.confidence === "number"
          ? clampProb(raw.confidence)
          : typeof raw.probability === "number"
            ? clampProb(raw.probability)
            : 1;
      return { type: "score", score: scoreNum, probabilities, confidence };
    }

    case "ranking": {
      if (Array.isArray(raw.scores) && raw.scores.every((v) => typeof v === "number" && Number.isFinite(v))) {
        return { type: "ranking", scores: raw.scores as number[] };
      }
      return undefined;
    }
  }
}

function buildMultimodalState(state: string, images?: readonly string[]): unknown {
  if (images === undefined || images.length === 0) return state;
  return [
    state,
    ...images.map((url) => ({
      type: "image_url",
      image_url: { url },
    })),
  ];
}

async function callJevProtocol(options: {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<{ readonly status: number; readonly result?: DecisionResult; readonly errorText?: string }> {
  const wireQuestions: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(options.questions)) {
    switch (q.type) {
      case "noul":
        wireQuestions[key] = { type: "noul", instructions: q.instructions };
        break;
      case "choice":
        wireQuestions[key] = { type: "choice", instructions: q.instructions, criteria: q.criteria };
        break;
      case "score":
        wireQuestions[key] = {
          type: "score",
          instructions: q.instructions,
          criteria: q.levels.map((lvl) => String(lvl)),
        };
        break;
      case "ranking":
        // Handled via chat fallback by caller when mixed
        break;
    }
  }

  const res = await options.fetchImpl(options.endpointUrl, {
    method: "POST",
    headers: buildHeaders(options.apiKey, options.headers),
    body: JSON.stringify({
      model: options.model,
      state: buildMultimodalState(options.state, options.images),
      questions: wireQuestions,
    }),
    signal: options.signal,
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    return { status: res.status, errorText };
  }

  const body = (await res.json()) as { answers?: Record<string, unknown>; model?: unknown };
  const answers: Record<string, DecisionAnswer> = {};
  const rawAnswers = isRecord(body.answers) ? body.answers : {};
  for (const [key, q] of Object.entries(options.questions)) {
    const normalized = normalizeDecisionAnswer(q, rawAnswers[key]);
    if (normalized !== undefined) answers[key] = normalized;
  }
  return {
    status: res.status,
    result: {
      answers,
      model: typeof body.model === "string" && body.model !== "" ? body.model : options.model,
    },
  };
}

async function callOpenAiDecisionsProtocol(options: {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<{ readonly status: number; readonly result?: DecisionResult; readonly errorText?: string }> {
  const wireQuestions: Array<Record<string, unknown>> = [];
  for (const [name, q] of Object.entries(options.questions)) {
    switch (q.type) {
      case "noul":
        wireQuestions.push({ name, type: "predicate", instructions: q.instructions });
        break;
      case "choice": {
        const criteriaNotes = Object.entries(q.criteria)
          .filter(([, desc]) => desc.trim() !== "")
          .map(([label, desc]) => `- ${label}: ${desc}`)
          .join("\n");
        const instructions = criteriaNotes === "" ? q.instructions : `${q.instructions}\n${criteriaNotes}`;
        wireQuestions.push({
          name,
          type: "choice",
          instructions,
          choices: Object.keys(q.criteria),
        });
        break;
      }
      case "score":
        wireQuestions.push({
          name,
          type: "score",
          instructions: q.instructions,
          levels: q.levels.map((lvl) => String(lvl)),
        });
        break;
      case "ranking":
        break;
    }
  }

  const res = await options.fetchImpl(options.endpointUrl, {
    method: "POST",
    headers: buildHeaders(options.apiKey, options.headers),
    body: JSON.stringify({
      model: options.model,
      input: buildMultimodalState(options.state, options.images),
      questions: wireQuestions,
    }),
    signal: options.signal,
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    return { status: res.status, errorText };
  }

  const body = (await res.json()) as { answers?: unknown; model?: unknown };
  const answers: Record<string, DecisionAnswer> = {};
  if (Array.isArray(body.answers)) {
    for (const row of body.answers) {
      if (!isRecord(row) || typeof row.name !== "string") continue;
      const q = options.questions[row.name];
      if (q === undefined) continue;
      const normalized = normalizeDecisionAnswer(q, row);
      if (normalized !== undefined) answers[row.name] = normalized;
    }
  } else if (isRecord(body.answers)) {
    for (const [key, q] of Object.entries(options.questions)) {
      const normalized = normalizeDecisionAnswer(q, body.answers[key]);
      if (normalized !== undefined) answers[key] = normalized;
    }
  }

  return {
    status: res.status,
    result: {
      answers,
      model: typeof body.model === "string" && body.model !== "" ? body.model : options.model,
    },
  };
}

async function callGeminiDecisionsProtocol(options: {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<{ readonly status: number; readonly result?: DecisionResult; readonly errorText?: string }> {
  const wireQuestions: Record<string, unknown> = {};
  for (const [key, q] of Object.entries(options.questions)) {
    switch (q.type) {
      case "noul":
        wireQuestions[key] = { type: "noul", instructions: q.instructions };
        break;
      case "choice":
        wireQuestions[key] = { type: "choice", instructions: q.instructions, criteria: q.criteria };
        break;
      case "score": {
        const legend: Record<string, string> = {};
        q.levels.forEach((lvl, idx) => {
          legend[String(idx + 1)] = String(lvl);
        });
        wireQuestions[key] = { type: "score", instructions: q.instructions, legend };
        break;
      }
      case "ranking":
        break;
    }
  }

  const res = await options.fetchImpl(options.endpointUrl, {
    method: "POST",
    headers: buildHeaders(options.apiKey, options.headers, "google"),
    body: JSON.stringify({
      model: options.model,
      input: buildMultimodalState(options.state, options.images),
      questions: wireQuestions,
    }),
    signal: options.signal,
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    return { status: res.status, errorText };
  }

  const body = (await res.json()) as { answers?: Record<string, unknown>; model?: unknown };
  const answers: Record<string, DecisionAnswer> = {};
  const rawAnswers = isRecord(body.answers) ? body.answers : {};
  for (const [key, q] of Object.entries(options.questions)) {
    const normalized = normalizeDecisionAnswer(q, rawAnswers[key]);
    if (normalized !== undefined) answers[key] = normalized;
  }

  return {
    status: res.status,
    result: {
      answers,
      model: typeof body.model === "string" && body.model !== "" ? body.model : options.model,
    },
  };
}

async function callLevantoSageProtocol(options: {
  readonly endpointUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly fetchImpl: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<{ readonly status: number; readonly result?: DecisionResult; readonly errorText?: string }> {
  const requests: Array<{ content: unknown; questions: Array<Record<string, unknown>> }> = [];
  const standardQuestions: Array<Record<string, unknown>> = [];

  for (const [id, q] of Object.entries(options.questions)) {
    switch (q.type) {
      case "noul":
        standardQuestions.push({ kind: "yesno", id, instructions: q.instructions });
        break;
      case "choice":
        standardQuestions.push({
          kind: "choice",
          id,
          instructions: q.instructions,
          options: Object.entries(q.criteria).map(([option, description]) => ({
            option,
            ...(description.trim() !== "" ? { description } : {}),
          })),
        });
        break;
      case "score":
        standardQuestions.push({
          kind: "scale",
          id,
          instructions: q.instructions,
          levels: q.levels.map((lvl, idx) => {
            const numeric = typeof lvl === "number" ? lvl : Number(lvl);
            return Number.isFinite(numeric) ? { level: numeric } : { level: idx + 1, description: String(lvl) };
          }),
        });
        break;
      case "ranking":
        requests.push({
          content: {
            kind: "list",
            value: q.candidates.map((content, idx) => ({ id: String(idx), content })),
          },
          questions: [
            {
              kind: "sort",
              id,
              instructions: options.state === "" ? q.instructions : `${q.instructions}\n\nContext:\n${options.state}`,
            },
          ],
        });
        break;
    }
  }

  if (standardQuestions.length > 0) {
    const content =
      options.images !== undefined && options.images.length > 0
        ? { kind: "image", media: options.images[0]!, text: options.state }
        : { kind: "text", value: options.state };
    requests.unshift({ content, questions: standardQuestions });
  }

  const res = await options.fetchImpl(options.endpointUrl, {
    method: "POST",
    headers: buildHeaders(options.apiKey, options.headers),
    body: JSON.stringify({ requests }),
    signal: options.signal,
  });

  if (!res.ok) {
    const errorText = await res.text().catch(() => "");
    return { status: res.status, errorText };
  }

  const body = (await res.json()) as {
    results?: unknown[];
    responses?: unknown[];
    model?: unknown;
  };
  const answers: Record<string, DecisionAnswer> = {};
  const flatItems: unknown[] = [];
  const groups = Array.isArray(body.results) ? body.results : Array.isArray(body.responses) ? body.responses : [];
  for (const entry of groups) {
    if (Array.isArray(entry)) {
      flatItems.push(...entry);
    } else if (isRecord(entry) && Array.isArray(entry.results)) {
      flatItems.push(...entry.results);
    } else {
      flatItems.push(entry);
    }
  }

  let resolvedModel = options.model;
  for (const item of flatItems) {
    if (!isRecord(item) || typeof item.id !== "string" || !isRecord(item.result)) continue;
    const q = options.questions[item.id];
    if (q === undefined) continue;
    if (isRecord(item.meta) && typeof item.meta.model === "string" && item.meta.model !== "") {
      resolvedModel = item.meta.model;
    }
    const r = item.result;
    switch (q.type) {
      case "noul": {
        const normalized = normalizeDecisionAnswer(q, r);
        if (normalized !== undefined) answers[item.id] = normalized;
        break;
      }
      case "choice": {
        const probabilities: Record<string, number> = {};
        if (Array.isArray(r.probabilities)) {
          for (const row of r.probabilities) {
            if (isRecord(row) && typeof row.option === "string" && typeof row.probability === "number") {
              probabilities[row.option] = row.probability;
            }
          }
        }
        if (typeof r.chosen === "string") {
          answers[item.id] = {
            type: "choice",
            choice: r.chosen,
            probabilities,
            confidence: typeof r.probability === "number" ? clampProb(r.probability) : (probabilities[r.chosen] ?? 1),
          };
        }
        break;
      }
      case "score": {
        const probabilities: Record<string, number> = {};
        if (Array.isArray(r.probabilities)) {
          for (const row of r.probabilities) {
            if (isRecord(row) && typeof row.level === "number" && typeof row.probability === "number") {
              probabilities[String(row.level)] = row.probability;
            }
          }
        }
        if (typeof r.expectation === "number" && Number.isFinite(r.expectation)) {
          answers[item.id] = {
            type: "score",
            score: r.expectation,
            probabilities,
            confidence: typeof r.confidence === "number" ? clampProb(r.confidence) : 1,
          };
        }
        break;
      }
      case "ranking": {
        if (Array.isArray(r.sorted)) {
          const n = q.candidates.length;
          const scores = new Array<number>(n).fill(0);
          r.sorted.forEach((rawId, rankIdx) => {
            const candidateIdx = Number(rawId);
            if (Number.isInteger(candidateIdx) && candidateIdx >= 0 && candidateIdx < n) {
              scores[candidateIdx] = n <= 1 ? 1 : Number(((n - 1 - rankIdx) / (n - 1)).toFixed(4));
            }
          });
          answers[item.id] = { type: "ranking", scores };
        }
        break;
      }
    }
  }

  return {
    status: res.status,
    result: { answers, model: resolvedModel },
  };
}

export async function callDecisionsViaChatCompletions(options: {
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<DecisionResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const base = normalizeBaseUrl(options.baseUrl);
  const promptSpec = Object.entries(options.questions).map(([key, q]) => ({ key, ...q }));
  const system =
    "You are a calibrated structured decision engine. Return ONLY valid JSON with top-level key `answers` mapping each question key to its answer: " +
    'for `choice`: `{"type":"choice","choice":"<key>","probabilities":{"<key>":0.9},"confidence":0.9}`; ' +
    'for `noul`: `{"type":"noul","noul":true,"probabilities":{"true":0.9,"false":0.1},"confidence":0.9}`; ' +
    'for `score`: `{"type":"score","score":5,"probabilities":{},"confidence":0.8}`; ' +
    'for `ranking`: `{"type":"ranking","scores":[0.9,0.2]}`.';

  const res = await fetchFn(`${base}/chat/completions`, {
    method: "POST",
    headers: buildHeaders(options.apiKey, options.headers),
    body: JSON.stringify({
      model: options.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: JSON.stringify({ state: options.state, questions: promptSpec }),
        },
      ],
    }),
    signal: options.signal,
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Decision chat fallback failed with HTTP ${res.status}${detail ? `: ${detail.slice(0, 240)}` : ""}`,
    );
  }
  const body = (await res.json()) as {
    model?: unknown;
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const rawText = String(body.choices?.[0]?.message?.content ?? "{}");
  const parsed = JSON.parse(rawText) as { answers?: Record<string, unknown> };
  const rawAnswers = isRecord(parsed.answers) ? parsed.answers : {};
  const answers: Record<string, DecisionAnswer> = {};
  for (const [key, q] of Object.entries(options.questions)) {
    const raw = rawAnswers[key];
    const normalized = normalizeDecisionAnswer(q, raw);
    if (normalized !== undefined) {
      answers[key] = normalized;
    } else if (isRecord(raw)) {
      answers[key] = raw as DecisionAnswer;
    }
  }
  return {
    answers,
    model: typeof body.model === "string" && body.model !== "" ? body.model : options.model,
  };
}

/**
 * Executes a decision request against the resolved `DecisionCapabilities`.
 * Falls back to `/chat/completions` for 404/405/501 or unsupported question kinds
 * (e.g. `ranking` on protocols without native sort).
 */
export async function executeDecisionRequest(options: {
  readonly capabilities: DecisionCapabilities;
  readonly baseUrl: string;
  readonly apiKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}): Promise<DecisionResult> {
  const fetchFn = options.fetchImpl ?? fetch;
  const { capabilities } = options;

  if (capabilities.protocol === "chat-completions") {
    return callDecisionsViaChatCompletions({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      headers: options.headers,
      model: options.model,
      state: options.state,
      questions: options.questions,
      fetchImpl: fetchFn,
      signal: options.signal,
    });
  }

  // Split questions into natively supported vs fallback-only (e.g., `ranking` on Jev/OpenAI/Gemini).
  const supportedQuestions: Record<string, DecisionQuestion> = {};
  const fallbackQuestions: Record<string, DecisionQuestion> = {};
  for (const [key, q] of Object.entries(options.questions)) {
    if (capabilities.features.includes(q.type)) {
      supportedQuestions[key] = q;
    } else {
      fallbackQuestions[key] = q;
    }
  }

  const mergedAnswers: Record<string, DecisionAnswer> = {};
  let resolvedModel = options.model;

  if (Object.keys(supportedQuestions).length > 0) {
    const common = {
      endpointUrl: capabilities.endpointUrl,
      apiKey: options.apiKey,
      headers: options.headers,
      model: options.model,
      state: options.state,
      images: options.images,
      questions: supportedQuestions,
      fetchImpl: fetchFn,
      signal: options.signal,
    };
    let outcome: { readonly status: number; readonly result?: DecisionResult; readonly errorText?: string };
    switch (capabilities.protocol) {
      case "jev":
        outcome = await callJevProtocol(common);
        break;
      case "openai-decisions":
        outcome = await callOpenAiDecisionsProtocol(common);
        break;
      case "gemini-decisions":
        outcome = await callGeminiDecisionsProtocol(common);
        break;
      case "levanto-sage":
        outcome = await callLevantoSageProtocol(common);
        break;
    }

    if (outcome.result !== undefined) {
      Object.assign(mergedAnswers, outcome.result.answers);
      resolvedModel = outcome.result.model;
    } else if (outcome.status === 404 || outcome.status === 405 || outcome.status === 501) {
      Object.assign(fallbackQuestions, supportedQuestions);
    } else {
      const detail = outcome.errorText ? `: ${outcome.errorText.slice(0, 240)}` : "";
      throw new Error(`POST ${capabilities.endpointUrl} failed with HTTP ${outcome.status}${detail}`);
    }
  }

  if (Object.keys(fallbackQuestions).length > 0) {
    const fallbackOut = await callDecisionsViaChatCompletions({
      baseUrl: options.baseUrl,
      apiKey: options.apiKey,
      headers: options.headers,
      model: options.model,
      state: options.state,
      questions: fallbackQuestions,
      fetchImpl: fetchFn,
      signal: options.signal,
    });
    Object.assign(mergedAnswers, fallbackOut.answers);
    if (Object.keys(supportedQuestions).length === 0) {
      resolvedModel = fallbackOut.model;
    }
  }

  return { answers: mergedAnswers, model: resolvedModel };
}
