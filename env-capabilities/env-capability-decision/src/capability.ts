/**
 * Universal `decide/yesno` and `decide/choose` capability supporting any decision
 * protocol (`jev`, `openai-decisions`, `gemini-decisions`, `levanto-sage`, or auto-detected)
 * with automatic fallback to a structured-output `complete` callback or fallback chat endpoint.
 * An abort never falls back. A failure is never an allow.
 */
import { EnvCapability } from "@here.build/arrival";
import {
  callDecisionsViaChatCompletions,
  DECISION_PROTOCOLS,
  defaultBaseUrlForProtocol,
  defaultModelForProtocol,
  executeDecisionRequest,
  probeDecisionCapabilities,
  type DecisionCapabilities,
  type DecisionProtocol,
  type DecisionQuestion,
} from "@inhuman.tools/decision-protocol";
import { z } from "zod";

export class DecideError extends Error {
  override readonly name = "DecideError";

  static invariant(condition: unknown, message: string): asserts condition {
    if (!condition) throw new DecideError(message);
  }
}

export type DecideRequest =
  | { kind: "yesno"; instructions: string; document?: string }
  | {
      kind: "choose";
      instructions: string;
      options: readonly { option: string; description?: string }[];
      document?: string;
    };

export type DecideComplete = (request: DecideRequest) => Promise<unknown>;

export type DecisionCapabilityConfig = {
  readonly document?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly protocol?: DecisionProtocol | "auto";
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly complete?: DecideComplete;
  readonly fallbackBaseUrl?: string;
  readonly fallbackApiKey?: string;
  readonly fallbackModel?: string;
};

const NOT_A_VOTE = "structured answer is not a vote";

const decideRequest: z.ZodType<DecideRequest, DecideRequest> = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("yesno"), instructions: z.string(), document: z.string().optional() }),
  z.object({
    kind: z.literal("choose"),
    instructions: z.string(),
    document: z.string().optional(),
    options: z.array(z.object({ option: z.string(), description: z.string().optional() })).readonly(),
  }),
]);

const protocolSchema = z.enum(["auto", ...DECISION_PROTOCOLS]);

const configuration = {
  document: z.string().default(""),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  model: z.string().optional(),
  protocol: protocolSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  fetch: z.custom<typeof fetch>((value) => typeof value === "function").optional(),
  complete: z.function({ input: [decideRequest], output: z.promise(z.unknown()) }).optional(),
  fallbackBaseUrl: z.string().optional(),
  fallbackApiKey: z.string().optional(),
  fallbackModel: z.string().optional(),
};

type Self = {
  readonly configuration: {
    readonly document: string;
    readonly baseUrl?: string;
    readonly apiKey?: string;
    readonly model?: string;
    readonly protocol?: DecisionProtocol | "auto";
    readonly headers?: Readonly<Record<string, string>>;
    readonly fetch?: typeof fetch;
    readonly complete?: DecideComplete;
    readonly fallbackBaseUrl?: string;
    readonly fallbackApiKey?: string;
    readonly fallbackModel?: string;
  };
};

function present(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function nonEmpty(description: string | undefined): string | undefined {
  return description === undefined || description === "" ? undefined : description;
}

function jsonValue(raw: unknown): unknown {
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new DecideError(NOT_A_VOTE);
    }
  }
  if (!isRecord(parsed) || !Object.hasOwn(parsed, "value")) throw new DecideError(NOT_A_VOTE);
  return parsed.value;
}

function yesNo(value: unknown): "yes" | "no" | false {
  if (value === null) return false;
  if (value === "yes" || value === "no") return value;
  throw new DecideError(NOT_A_VOTE);
}

function choice(value: unknown, options: readonly { option: string }[]): string | false {
  if (value === null) return false;
  if (typeof value !== "string") throw new DecideError(NOT_A_VOTE);
  DecideError.invariant(
    options.some((row) => row.option === value),
    "choice outside options",
  );
  return value;
}

function pairRows(rows: readonly unknown[]): readonly (readonly [string, string?])[] {
  return rows.map((row) => {
    if (!Array.isArray(row) || row.length === 0 || row.length > 2 || typeof row[0] !== "string") {
      throw new DecideError(NOT_A_VOTE);
    }
    if (row.length === 1) return [row[0]];
    if (typeof row[1] !== "string") throw new DecideError(NOT_A_VOTE);
    return [row[0], row[1]];
  });
}

function toProtocolQuestion(request: DecideRequest): DecisionQuestion {
  if (request.kind === "yesno") {
    return { type: "noul", instructions: request.instructions };
  }
  const criteria: Record<string, string> = {};
  for (const option of request.options) {
    criteria[option.option] = option.description ?? "";
  }
  return { type: "choice", instructions: request.instructions, criteria };
}

const capabilityCache = new Map<string, Promise<DecisionCapabilities>>();

async function resolveCapabilities(
  baseUrl: string,
  config: Self["configuration"],
): Promise<DecisionCapabilities> {
  const protocol = config.protocol ?? "auto";
  const cacheKey = `${baseUrl}\0${protocol}`;
  const existing = config.fetch === undefined ? capabilityCache.get(cacheKey) : undefined;
  if (existing !== undefined) return existing;

  const pending = probeDecisionCapabilities({
    baseUrl,
    apiKey: config.apiKey,
    headers: config.headers,
    preferredProtocol: protocol,
    fetchImpl: config.fetch,
  });
  if (config.fetch === undefined) {
    capabilityCache.set(cacheKey, pending);
    pending.catch(() => capabilityCache.delete(cacheKey));
  }
  return pending;
}

async function nativeVote(self: Self, request: DecideRequest): Promise<unknown> {
  const config = self.configuration;
  const protocol = config.protocol;
  const baseUrl =
    present(config.baseUrl) ??
    (protocol !== undefined && protocol !== "auto" ? defaultBaseUrlForProtocol(protocol) : undefined);
  DecideError.invariant(baseUrl !== undefined, "missing decision baseUrl");

  const capabilities = await resolveCapabilities(baseUrl, config);
  const model = present(config.model) ?? defaultModelForProtocol(capabilities.protocol);
  DecideError.invariant(model !== "", "missing decision model");

  const document = config.document === "" ? request.instructions : config.document;
  const result = await executeDecisionRequest({
    capabilities,
    baseUrl,
    apiKey: config.apiKey,
    headers: config.headers,
    model,
    state: document,
    questions: { vote: toProtocolQuestion(request) },
    fetchImpl: config.fetch,
  });

  const answer = result.answers.vote;
  if (answer === undefined) return { value: null };
  if (request.kind === "yesno") {
    if (answer.type !== "noul") throw new DecideError(NOT_A_VOTE);
    return { value: answer.noul ? "yes" : "no" };
  }
  if (answer.type !== "choice") throw new DecideError(NOT_A_VOTE);
  return { value: answer.choice };
}

async function fallbackVote(self: Self, request: DecideRequest): Promise<unknown> {
  const config = self.configuration;
  const document = config.document === "" ? request.instructions : config.document;
  if (config.complete !== undefined) {
    return jsonValue(await config.complete(config.document === "" ? request : { ...request, document }));
  }
  const fallbackBaseUrl = present(config.fallbackBaseUrl);
  const fallbackModel = present(config.fallbackModel);
  if (fallbackBaseUrl !== undefined && fallbackModel !== undefined) {
    const result = await callDecisionsViaChatCompletions({
      baseUrl: fallbackBaseUrl,
      apiKey: config.fallbackApiKey,
      headers: config.headers,
      model: fallbackModel,
      state: document,
      questions: { vote: toProtocolQuestion(request) },
      fetchImpl: config.fetch,
    });
    const answer = result.answers.vote;
    if (answer === undefined) return null;
    if (request.kind === "yesno") {
      if (answer.type !== "noul") throw new DecideError(NOT_A_VOTE);
      return answer.noul ? "yes" : "no";
    }
    if (answer.type !== "choice") throw new DecideError(NOT_A_VOTE);
    return answer.choice;
  }
  throw new DecideError("no structured complete");
}

async function vote(self: Self, request: DecideRequest): Promise<unknown> {
  try {
    return jsonValue(await nativeVote(self, request));
  } catch (error) {
    if (isAbort(error)) throw error;
    return fallbackVote(self, request);
  }
}

/** Reads universal decision + structured fallback settings from environment variables. */
export function resolveDecisionConfigFromEnv(env: NodeJS.ProcessEnv): DecisionCapabilityConfig | undefined {
  const rawProtocol = present(env.POLICY_DECISION_PROTOCOL) ?? present(env.DECISION_PROTOCOL);
  const protocol = rawProtocol !== undefined && protocolSchema.safeParse(rawProtocol).success
    ? (rawProtocol as DecisionProtocol | "auto")
    : undefined;
  const baseUrl = present(env.POLICY_DECISION_URL) ?? present(env.DECISION_BASE_URL);
  const model = present(env.POLICY_DECISION_MODEL) ?? present(env.DECISION_MODEL);
  const apiKey =
    present(env.POLICY_DECISION_API_KEY) ??
    present(env.DECISION_API_KEY) ??
    (protocol === "jev" ? present(env.TYPESAFE_API_KEY) ?? present(env.JEV_API_KEY) : undefined) ??
    (protocol === "levanto-sage" ? present(env.SAGE_API_KEY) : undefined) ??
    (protocol === "openai-decisions" ? present(env.OPENAI_API_KEY) : undefined) ??
    (protocol === "gemini-decisions" ? present(env.GEMINI_API_KEY) : undefined);

  const fallbackBaseUrl = present(env.POLICY_FALLBACK_URL);
  const fallbackApiKey = present(env.POLICY_FALLBACK_API_KEY);
  const fallbackModel = present(env.POLICY_FALLBACK_MODEL);

  if (
    baseUrl === undefined &&
    model === undefined &&
    protocol === undefined &&
    fallbackBaseUrl === undefined &&
    fallbackModel === undefined
  ) {
    return undefined;
  }

  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(model === undefined ? {} : { model }),
    ...(protocol === undefined ? {} : { protocol }),
    ...(fallbackBaseUrl === undefined ? {} : { fallbackBaseUrl }),
    ...(fallbackApiKey === undefined ? {} : { fallbackApiKey }),
    ...(fallbackModel === undefined ? {} : { fallbackModel }),
  };
}

export const decisionCapability = EnvCapability.define("decision/universal", {
  configuration,
  symbols: (symbol, sz) => {
    const named = sz.union([sz.list([sz.foldName]), sz.list([sz.foldName, sz.string])]);
    const textOrFalse = sz.union([sz.string, sz.booleanFalse]);
    const yesOrNo = sz.union([sz.literal("yes"), sz.literal("no"), sz.booleanFalse]);
    return {
      "decide/yesno": symbol.rosetta`decide/yesno: yes, no, or #f`(
        { input: [sz.string], output: [yesOrNo], provenance: "source" },
        async function (instructions) {
          return yesNo(await vote(this as Self, { kind: "yesno", instructions }));
        },
      ),
      "decide/choose": symbol.rosetta`decide/choose: one of the options, or #f`(
        { input: [sz.string, sz.list(named)], output: [textOrFalse], provenance: "source" },
        async function (instructions, rows: readonly unknown[]) {
          const options = pairRows(rows).map(([option, description]) => {
            const text = nonEmpty(description);
            return text === undefined ? { option } : { option, description: text };
          });
          return choice(await vote(this as Self, { kind: "choose", instructions, options }), options);
        },
      ),
    };
  },
});
