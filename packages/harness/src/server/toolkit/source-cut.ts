/**
 * Bounded source cut from live document entities at bot-call acceptance.
 *
 * Key invariants:
 * 1. Tail-first spine budgeting: walks from the origin completion backwards so
 *    the most recent completed work unit is guaranteed to fit inside budget,
 *    then restores chronological slice order.
 * 2. Captures both `ToolCallJob` and `ProgrammaticJob` (`scheme_repl`) observations.
 * 3. Scrubs prior memory recall outputs (`tingle`, `offload`) so recalled memories
 *    cannot self-ingest into new episodes (`mem0#4573` feedback-loop defense).
 * 4. Stamps `headCommit` and `touchedPaths` when running in a local Git workspace.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";

import {
  CompletionExpectation,
  owningTurn,
  ProgrammaticJob,
  reactChunks,
  SessionRoot,
  tapeCompletion,
  ToolCallJob,
  TurnApprovalNoteChunk,
  TurnNotificationChunk,
  TurnSteerChunk,
} from "@inhuman.tools/harness-model";

import { squeezeToolCall } from "#harness/context/index.js";

import { workspaceIdFromRoot } from "./plugin-workspace.js";

export type SourceRef = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly completionId: string;
  readonly entityId: string;
  readonly field: "prompt" | "response" | "tool-result";
  readonly start: number;
  readonly end: number;
};

export type SourceSlice = {
  readonly ref: SourceRef;
  readonly text: string;
  readonly digest: string;
};

export type SourceCut = {
  readonly version: 1;
  readonly workspaceId: string;
  readonly callerSessionId: string;
  readonly originTurnId: string;
  readonly originCompletionId: string;
  readonly invocationId: string;
  readonly callIndex: number;
  readonly slices: readonly SourceSlice[];
  readonly marker: { readonly wireName: string; readonly argsJson: string };
  readonly truncated: boolean;
  readonly digest: string;
  readonly headCommit?: string | null;
  readonly touchedPaths?: readonly string[];
};

const ACCEPTED_WORK_CHAR_LIMIT = 8000 * 4;
const TURN_CHAR_LIMIT = 2000 * 4;
const MEMORY_RECALL_TOOLS = new Set(["tingle", "offload"]);

export function sourceCutCharLimit(lifetime: "turn" | "call"): number {
  return lifetime === "turn" ? TURN_CHAR_LIMIT : ACCEPTED_WORK_CHAR_LIMIT;
}

function digestJson(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function sliceText(
  ref: Omit<SourceRef, "start" | "end">,
  text: string,
  budget: { remaining: number; truncated: boolean },
): SourceSlice | null {
  if (text === "" || budget.remaining <= 0) {
    if (text !== "" && budget.remaining <= 0) budget.truncated = true;
    return null;
  }
  let body = text;
  if (body.length > budget.remaining) {
    body = body.slice(0, budget.remaining);
    budget.truncated = true;
  }
  budget.remaining -= body.length;
  return {
    ref: { ...ref, start: 0, end: body.length },
    text: body,
    digest: digestJson(body),
  };
}

function tapeIndexOf(tape: readonly unknown[], completion: CompletionExpectation): number {
  for (let i = 0; i < tape.length; i += 1) {
    const cell = tape[i];
    if (cell === completion || tapeCompletion(cell) === completion) return i;
  }
  return -1;
}

type RoundToolCell = ToolCallJob | ProgrammaticJob;

function followingToolCells(completion: CompletionExpectation): RoundToolCell[] {
  const turn = owningTurn(completion);
  if (turn == null) return [];
  const tape = reactChunks(turn);
  const start = tapeIndexOf(tape, completion);
  if (start === -1) return [];
  const out: RoundToolCell[] = [];
  for (let index = start + 1; index < tape.length; index += 1) {
    const cell = tape[index];
    if (tapeCompletion(cell) != null) break;
    if (cell instanceof ToolCallJob || cell instanceof ProgrammaticJob) out.push(cell);
  }
  return out;
}

function collectTouchedPath(cell: RoundToolCell, out: Set<string>): void {
  if (cell instanceof ToolCallJob) {
    const raw = cell.args?.path ?? cell.args?.filePath;
    if (typeof raw === "string" && raw.trim() !== "") out.add(raw.trim());
  } else if (cell instanceof ProgrammaticJob) {
    for (const inner of cell.children) {
      if (inner instanceof ToolCallJob || inner instanceof ProgrammaticJob) {
        collectTouchedPath(inner, out);
      }
    }
  }
}

function collectCompletionSlices(
  root: SessionRoot,
  completion: CompletionExpectation,
  budget: { remaining: number; truncated: boolean },
  touchedPaths: Set<string>,
  stopBefore?: ToolCallJob,
): SourceSlice[] {
  const slices: SourceSlice[] = [];
  const turn = owningTurn(completion);
  const turnId = turn?.uuid ?? "";

  const cells = followingToolCells(completion);
  const filteredCells: RoundToolCell[] = [];
  for (const cell of cells) {
    if (stopBefore != null && cell.uuid === stopBefore.uuid) break;
    collectTouchedPath(cell, touchedPaths);
    if (cell instanceof ToolCallJob && MEMORY_RECALL_TOOLS.has(cell.name)) {
      continue;
    }
    filteredCells.push(cell);
  }

  // Reserve budget in forward order inside this round so prompt -> response -> tool-results stay coherent.
  for (const cell of completion.messages) {
    if (cell instanceof TurnNotificationChunk) {
      const row = sliceText(
        {
          sessionId: root.sessionId,
          turnId,
          completionId: completion.uuid,
          entityId: cell.uuid,
          field: "prompt",
        },
        cell.notificationText(),
        budget,
      );
      if (row != null) slices.push(row);
    }
    if (cell instanceof TurnApprovalNoteChunk) {
      const row = sliceText(
        {
          sessionId: root.sessionId,
          turnId,
          completionId: completion.uuid,
          entityId: cell.uuid,
          field: "prompt",
        },
        cell.approvalNoteText(),
        budget,
      );
      if (row != null) slices.push(row);
    }
    if (cell instanceof TurnSteerChunk) {
      const row = sliceText(
        {
          sessionId: root.sessionId,
          turnId,
          completionId: completion.uuid,
          entityId: cell.uuid,
          field: "prompt",
        },
        cell.completionMessage,
        budget,
      );
      if (row != null) slices.push(row);
    }
  }

  if (completion.userPrompt !== "") {
    const row = sliceText(
      {
        sessionId: root.sessionId,
        turnId,
        completionId: completion.uuid,
        entityId: completion.uuid,
        field: "prompt",
      },
      completion.userPrompt,
      budget,
    );
    if (row != null) slices.push(row);
  }

  if (completion.responseText !== "") {
    const row = sliceText(
      {
        sessionId: root.sessionId,
        turnId,
        completionId: completion.uuid,
        entityId: completion.uuid,
        field: "response",
      },
      completion.responseText,
      budget,
    );
    if (row != null) slices.push(row);
  }

  for (const cell of filteredCells) {
    const text = cell.completed
      ? cell instanceof ToolCallJob
        ? squeezeToolCall(cell, "compact")
        : cell.resultText()
      : "";
    const row = sliceText(
      {
        sessionId: root.sessionId,
        turnId,
        completionId: completion.uuid,
        entityId: cell.uuid,
        field: "tool-result",
      },
      text,
      budget,
    );
    if (row != null) slices.push(row);
  }

  return slices;
}

function callIndexOf(completion: CompletionExpectation, invocation: ToolCallJob): number {
  const jobs = followingToolCells(completion).filter((cell): cell is ToolCallJob => cell instanceof ToolCallJob);
  const index = jobs.findIndex((job) => job.uuid === invocation.uuid);
  return index === -1 ? jobs.length : index;
}

function readGitHeadShort(workspacePath: string): string | null {
  const trimmed = workspacePath.trim();
  if (trimmed === "" || !existsSync(trimmed)) return null;
  try {
    const res = spawnSync("git", ["-C", trimmed, "rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      timeout: 1_500,
    });
    if (res.status !== 0) return null;
    const sha = (res.stdout ?? "").trim();
    return sha === "" ? null : sha;
  } catch {
    return null;
  }
}

/** Build the authoritative source cut pinned at acceptance time (tail-first budgeted). */
export function buildSourceCut(
  root: SessionRoot,
  completion: CompletionExpectation,
  invocation: ToolCallJob,
  markerWireName: string,
  args: Readonly<Record<string, unknown>> | null,
  budgetChars: number,
): SourceCut {
  const budget = { remaining: budgetChars, truncated: false };
  const spine = completion.spine();
  const originIndex = spine.indexOf(completion);
  const effectiveSpine = originIndex === -1 ? [...spine, completion] : spine.slice(0, originIndex + 1);

  const roundChunksReversed: SourceSlice[][] = [];
  const touchedPaths = new Set<string>();

  for (let i = effectiveSpine.length - 1; i >= 0; i -= 1) {
    if (budget.remaining <= 0) {
      budget.truncated = true;
      break;
    }
    const current = effectiveSpine[i]!;
    const stopBefore = current === completion ? invocation : undefined;
    const roundSlices = collectCompletionSlices(root, current, budget, touchedPaths, stopBefore);
    if (roundSlices.length > 0) {
      roundChunksReversed.push(roundSlices);
    }
  }

  const slices = roundChunksReversed.reverse().flat();
  const turn = owningTurn(completion);
  const headCommit = readGitHeadShort(root.path ?? "");

  return {
    version: 1,
    workspaceId: workspaceIdFromRoot(root),
    callerSessionId: root.sessionId,
    originTurnId: turn?.uuid ?? "",
    originCompletionId: completion.uuid,
    invocationId: invocation.uuid,
    callIndex: callIndexOf(completion, invocation),
    slices,
    marker: { wireName: markerWireName, argsJson: JSON.stringify(args ?? {}) },
    truncated: budget.truncated,
    digest: digestJson(slices),
    headCommit,
    touchedPaths: [...touchedPaths],
  };
}
