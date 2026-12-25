/**
 * Known capability kinds and request/result envelopes.
 *
 * `can` on a driver is these short names (product law). Expectation/model kinds stay
 * the existing Expectation classes — v1 does not invent third-party wire kinds.
 */
import type {
  CompletionExpectation,
  CompletionMessage,
  CompletionResult,
  McpToolResult,
  WebExtractResult,
  WebSearchResult,
} from "@inhuman.tools/harness-model";

import { parseWith } from "./parse.js";
import {
  CAPABILITY_KINDS,
  capabilityKindSchema,
  capabilityRequestSchema,
  type DECISION_FEATURES,
  type DECISION_PROTOCOLS,
} from "./schemas/provider.js";

export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];
export type DecisionProtocol = (typeof DECISION_PROTOCOLS)[number];
export type DecisionFeature = (typeof DECISION_FEATURES)[number];

export type DecisionCapabilities = {
  readonly protocol: DecisionProtocol;
  readonly endpointUrl: string;
  readonly native: boolean;
  readonly features: readonly DecisionFeature[];
};

/** Sync tags of the harness-model Expectation kinds each `can` token claims. */
export const CAPABILITY_EXPECTATION = {
  completion: "harness:expectation:completion",
  mcp: "harness:expectation:mcp-tool",
  "web-search": "harness:expectation:web-search",
  "web-extract": "harness:expectation:web-extract",
  embedding: "harness:expectation:embedding",
  decision: "harness:expectation:decision",
} as const satisfies Record<CapabilityKind, string>;

export const CAPABILITY_METHOD = {
  completion: "complete",
  mcp: "callTool",
  "web-search": "webSearch",
  "web-extract": "webExtract",
  embedding: "embed",
  decision: "decide",
} as const satisfies Record<CapabilityKind, string>;

export function isCapabilityKind(value: unknown): value is CapabilityKind {
  return capabilityKindSchema.safeParse(value).success;
}

export function parseCapabilityKind(value: unknown): CapabilityKind {
  return parseWith(capabilityKindSchema, value);
}

export function admitCapability(can: readonly string[], kind: CapabilityKind): boolean {
  return can.includes(kind);
}

export type CompleteFields = {
  readonly model: string;
  readonly promptText?: string;
  readonly messages?: CompletionMessage[];
  readonly responseSchemaJson?: string;
  readonly systemNote?: string;
  readonly signal?: AbortSignal;
  /** Required. Homed on a session document. Mutated in place. */
  readonly round: CompletionExpectation;
};

export type CompleteRequest = CompleteFields & {
  readonly connectionId: string;
};
export type ConnectionCompleteRequest = CompleteFields;
export type CompleteResult = CompletionResult;

export type McpCallRequest = {
  readonly connectionId: string;
  readonly serverToolName: string;
  readonly args: Record<string, unknown>;
  readonly signal?: AbortSignal;
  readonly onDispatch?: () => void;
};
export type ConnectionMcpCallRequest = Omit<McpCallRequest, "connectionId">;
export type McpCallResult = McpToolResult;

export type WebSearchRequest = {
  readonly connectionId: string;
  readonly query: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
};
export type ConnectionWebSearchRequest = Omit<WebSearchRequest, "connectionId">;
export type WebSearchCapabilityResult = WebSearchResult;

export type WebExtractRequest = {
  readonly connectionId: string;
  readonly url: string;
  readonly charLimit?: number;
  readonly signal?: AbortSignal;
};
export type ConnectionWebExtractRequest = Omit<WebExtractRequest, "connectionId">;
export type WebExtractCapabilityResult = WebExtractResult;

export type EmbedPurpose = "query" | "document";

export type EmbedRequest = {
  readonly connectionId: string;
  readonly model: string;
  readonly inputs: readonly string[];
  readonly purpose?: EmbedPurpose;
  readonly dimensions?: number;
  readonly signal?: AbortSignal;
};
export type ConnectionEmbedRequest = Omit<EmbedRequest, "connectionId">;
export type EmbedResult = {
  readonly vectors: readonly (readonly number[])[];
  readonly dimensions: number;
  readonly model: string;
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

export type DecisionRequest = {
  readonly connectionId: string;
  readonly model: string;
  readonly state: string;
  readonly images?: readonly string[];
  readonly questions: Readonly<Record<string, DecisionQuestion>>;
  readonly signal?: AbortSignal;
};
export type ConnectionDecisionRequest = Omit<DecisionRequest, "connectionId">;
export type DecisionResult = {
  readonly answers: Readonly<Record<string, DecisionAnswer>>;
  readonly model: string;
};

export type DecideChoiceFields = {
  readonly model: string;
  readonly state: string;
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
  readonly images?: readonly string[];
  readonly systemNote?: string;
  /** Optional homed CompletionExpectation for session tracking/structured-output dispatch. */
  readonly round?: CompletionExpectation;
  readonly signal?: AbortSignal;
};

export type DecideChoiceRequest = DecideChoiceFields & {
  readonly connectionId: string;
};
export type ConnectionDecideChoiceRequest = DecideChoiceFields;
export type DecideChoiceResult = {
  readonly choice: string;
  readonly model: string;
  readonly confidence?: number;
  readonly probabilities?: Readonly<Record<string, number>>;
};

export type DecideYesnoFields = {
  readonly model: string;
  readonly state: string;
  readonly instructions: string;
  readonly images?: readonly string[];
  readonly systemNote?: string;
  /** Optional homed CompletionExpectation for session tracking/structured-output dispatch. */
  readonly round?: CompletionExpectation;
  readonly signal?: AbortSignal;
};

export type DecideYesnoRequest = DecideYesnoFields & {
  readonly connectionId: string;
};
export type ConnectionDecideYesnoRequest = DecideYesnoFields;
export type DecideYesnoResult = {
  readonly answer: boolean;
  readonly model: string;
  readonly confidence?: number;
  readonly probabilities?: { readonly true: number; readonly false: number };
};

export type CapabilityRequest =
  | { readonly kind: "completion"; readonly request: CompleteRequest }
  | { readonly kind: "mcp"; readonly request: McpCallRequest }
  | { readonly kind: "web-search"; readonly request: WebSearchRequest }
  | { readonly kind: "web-extract"; readonly request: WebExtractRequest }
  | { readonly kind: "embedding"; readonly request: EmbedRequest }
  | { readonly kind: "decision"; readonly request: DecisionRequest };

export type CapabilityResult =
  | { readonly kind: "completion"; readonly result: CompleteResult }
  | { readonly kind: "mcp"; readonly result: McpCallResult }
  | { readonly kind: "web-search"; readonly result: WebSearchCapabilityResult }
  | {
      readonly kind: "web-extract";
      readonly result: WebExtractCapabilityResult;
    }
  | { readonly kind: "embedding"; readonly result: EmbedResult }
  | { readonly kind: "decision"; readonly result: DecisionResult };

/**
 * Duck-typed interned connection face. Generic admission uses this, not a
 * vendor `instanceof`.
 */
export type CapabilityConnection = {
  readonly connectionId: string;
  complete?(req: ConnectionCompleteRequest): Promise<CompleteResult>;
  callTool?(req: ConnectionMcpCallRequest): Promise<McpCallResult>;
  webSearch?(req: ConnectionWebSearchRequest): Promise<WebSearchCapabilityResult>;
  webExtract?(req: ConnectionWebExtractRequest): Promise<WebExtractCapabilityResult>;
  embed?(req: ConnectionEmbedRequest): Promise<EmbedResult>;
  /** Optional usable state budget after reserving space for the decision questions. */
  decisionStateMaxChars?(model: string, questions: ConnectionDecisionRequest["questions"]): number;
  decide?(req: ConnectionDecisionRequest): Promise<DecisionResult>;
  decideChoice?(req: ConnectionDecideChoiceRequest): Promise<DecideChoiceResult>;
  decideYesno?(req: ConnectionDecideYesnoRequest): Promise<DecideYesnoResult>;
};

export function parseCapabilityRequest(value: unknown): CapabilityRequest {
  return parseWith(capabilityRequestSchema, value) as CapabilityRequest;
}

export function connectionSupports(connection: CapabilityConnection, kind: CapabilityKind): boolean {
  const method = CAPABILITY_METHOD[kind];
  return typeof connection[method] === "function";
}

export function connectionSupportsDecideChoice(connection: CapabilityConnection): boolean {
  return (
    typeof connection.decideChoice === "function" ||
    typeof connection.decide === "function" ||
    typeof connection.complete === "function"
  );
}

export function connectionSupportsDecideYesno(connection: CapabilityConnection): boolean {
  return (
    typeof connection.decideYesno === "function" ||
    typeof connection.decide === "function" ||
    typeof connection.complete === "function"
  );
}
