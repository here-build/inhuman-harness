/**
 * Shared helpers for `decideChoice` and `decideYesno`:
 * - Translating to/from native `DecisionQuestion` / `DecisionResult`
 * - Building structured-output JSON schemas & prompts for completion models
 * - Parsing & validating structured JSON responses
 */
import type {
  ConnectionDecideChoiceRequest,
  ConnectionDecideYesnoRequest,
  DecideChoiceResult,
  DecideYesnoResult,
  DecisionQuestion,
  DecisionResult,
} from "./capabilities.js";

export const DECIDE_QUESTION_ID = "decision";

export function clipDecisionState(state: string, maxChars?: number): string {
  if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars <= 0) return state;
  if (state.length <= maxChars) return state;
  return state.slice(state.length - maxChars);
}

export function decideChoiceQuestion(
  req: Pick<ConnectionDecideChoiceRequest, "instructions" | "criteria">,
): Readonly<Record<string, DecisionQuestion>> {
  const keys = Object.keys(req.criteria);
  if (keys.length === 0) {
    throw new Error("decideChoice requires at least one criterion");
  }
  return {
    [DECIDE_QUESTION_ID]: {
      type: "choice",
      instructions: req.instructions,
      criteria: req.criteria,
    },
  };
}

export function decideYesnoQuestion(
  req: Pick<ConnectionDecideYesnoRequest, "instructions">,
): Readonly<Record<string, DecisionQuestion>> {
  return {
    [DECIDE_QUESTION_ID]: {
      type: "noul",
      instructions: req.instructions,
    },
  };
}

export function extractDecideChoiceResult(
  result: DecisionResult,
  criteria: Readonly<Record<string, string>>,
  fallbackModel: string,
): DecideChoiceResult {
  const answer = result.answers[DECIDE_QUESTION_ID];
  if (answer?.type !== "choice") {
    throw new Error(`decision backend returned no choice answer for ${DECIDE_QUESTION_ID}`);
  }
  if (!Object.hasOwn(criteria, answer.choice)) {
    throw new Error(
      `decision backend returned unexpected choice "${answer.choice}" (expected one of: ${Object.keys(criteria).join(", ")})`,
    );
  }
  return {
    choice: answer.choice,
    model: result.model || fallbackModel,
    confidence: answer.confidence,
    probabilities: answer.probabilities,
  };
}

export function extractDecideYesnoResult(result: DecisionResult, fallbackModel: string): DecideYesnoResult {
  const answer = result.answers[DECIDE_QUESTION_ID];
  if (answer?.type !== "noul") {
    throw new Error(`decision backend returned no yes/no answer for ${DECIDE_QUESTION_ID}`);
  }
  return {
    answer: answer.noul,
    model: result.model || fallbackModel,
    confidence: answer.confidence,
    probabilities: answer.probabilities,
  };
}

export function decideChoiceResponseSchema(criteria: Readonly<Record<string, string>>): Record<string, unknown> {
  const keys = Object.keys(criteria);
  if (keys.length === 0) {
    throw new Error("decideChoice requires at least one criterion");
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["choice"],
    properties: {
      choice: {
        type: "string",
        enum: keys,
      },
    },
  };
}

export function decideYesnoResponseSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["answer"],
    properties: {
      answer: {
        type: "boolean",
      },
    },
  };
}

export function buildDecideChoicePrompt(req: Pick<ConnectionDecideChoiceRequest, "instructions" | "criteria" | "state" | "systemNote">): {
  readonly system: string;
  readonly user: string;
} {
  const baseSystem =
    "You are a strict classifier. Evaluate the instructions, choose the single best option key from the allowed choices, and respond ONLY with valid JSON matching the schema.";
  const system = req.systemNote && req.systemNote.trim() !== "" ? `${baseSystem}\n\n${req.systemNote.trim()}` : baseSystem;
  const choices = Object.entries(req.criteria)
    .map(([key, description]) => (description.trim() === "" ? `- ${key}` : `- ${key}: ${description}`))
    .join("\n");
  const parts = [`Instructions:\n${req.instructions.trim()}`, `Choices:\n${choices}`];
  if (req.state.trim() !== "") {
    parts.push(`Context:\n${req.state}`);
  }
  return { system, user: parts.join("\n\n") };
}

export function buildDecideYesnoPrompt(req: Pick<ConnectionDecideYesnoRequest, "instructions" | "state" | "systemNote">): {
  readonly system: string;
  readonly user: string;
} {
  const baseSystem =
    "You are a strict binary classifier. Evaluate the question against the context and respond ONLY with valid JSON matching the schema ({ \"answer\": true | false }).";
  const system = req.systemNote && req.systemNote.trim() !== "" ? `${baseSystem}\n\n${req.systemNote.trim()}` : baseSystem;
  const parts = [`Question (answer true or false):\n${req.instructions.trim()}`];
  if (req.state.trim() !== "") {
    parts.push(`Context:\n${req.state}`);
  }
  return { system, user: parts.join("\n\n") };
}

function parseJsonObject(text: string, label: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed === "") {
    throw new Error(`${label} returned empty response`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`${label} returned invalid JSON: ${message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} returned non-object JSON`);
  }
  return parsed as Record<string, unknown>;
}

export function parseDecideChoiceJson(
  text: string,
  criteria: Readonly<Record<string, string>>,
  model: string,
): DecideChoiceResult {
  const obj = parseJsonObject(text, "decideChoice");
  const choice = obj.choice;
  if (typeof choice !== "string" || !Object.hasOwn(criteria, choice)) {
    throw new Error(
      `decideChoice returned invalid choice ${JSON.stringify(choice)} (expected one of: ${Object.keys(criteria).join(", ")})`,
    );
  }
  return { choice, model };
}

export function parseDecideYesnoJson(text: string, model: string): DecideYesnoResult {
  const obj = parseJsonObject(text, "decideYesno");
  if (typeof obj.answer !== "boolean") {
    throw new Error(`decideYesno returned non-boolean answer: ${JSON.stringify(obj.answer)}`);
  }
  return { answer: obj.answer, model };
}
