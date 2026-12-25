import {
  AgentCallJob,
  type BlobPeek,
  BotCallJob,
  CallJob,
  CONTEXT_NEED_TOOL_NAME,
  CompletionJob,
  FailureOutcome,
  FileMutateToolJob,
  MCPToolJob,
  parseUpdateMetadataArgs,
  roundFactsOfCompletion,
  SuccessfulOutcome,
  ProgrammaticJob,
  SessionTurn,
  type SessionRoot,
  ToolCallJob,
  TurnNotificationChunk,
  UPDATE_METADATA_TOOL_NAME,
  type UserAttachmentIdentity,
  type UserVisualIdentity,
} from "@inhuman.tools/harness-model";

import type { ToolCallDescriptor, TranscriptSessionGlance } from "./context.js";
import { displayPath } from "./read-line.js";
import { schemeProgramUnwrap, schemeSideChannelOnly } from "./scheme-unwrap.js";
import { reduceSession, type FileFact, type SessionEvent } from "./session-reducer.js";
import {
  fileFact,
  outcomeOf,
  schemeReceipt,
  schemeSummary,
  toolReceiptWithKind,
  type ToolBody,
  type ToolOutcome,
} from "./tool-receipt.js";

export type SystemToolCellKind = "turn-stopped" | "unreadable-step" | "model-interrupted" | "model-failed";

export type ToolCell = {
  readonly kind: "tool";
  readonly id: string;
  /** The verb and its object. The outcome is a separate fact, not text. */
  readonly summary: string;
  readonly outcome: ToolOutcome;
  readonly body: ToolBody;
  readonly file?: FileFact;
  readonly call?: ToolCallDescriptor;
  readonly running?: boolean;
  readonly turnStop?: string;
  readonly systemKind?: SystemToolCellKind;
  readonly defaultBodyFallback?: boolean;
  /** A call of the read family. Presence, not a successful fact, is what folds the row. */
  readonly look?: Look;
  readonly edits?: { readonly mutationIds: readonly string[]; readonly roundIds: readonly string[] };
  /** Inner calls of a scheme invocation. They are not sibling tape rows. */
  readonly nested?: readonly TapeCell[];
  /** A program that made calls: its dataflow graph opens from here, its inner jobs give the graph's cards their state. */
  readonly program?: ProgrammaticJob;
};

/** How the tape says what a read-family call looked at: `Reading`, `Searching for`, `Finding`. */
export type LookVerb = "read" | "search" | "find";

/** What one read-family call (tool-behavior's `readCall` set) looked at, before display paths. */
type Look = {
  readonly verb: LookVerb;
  /** A file or directory path to read; the pattern or query to search. */
  readonly target: string;
  readonly dir: boolean;
  /** Where a search looked, raw. */
  readonly scope: string;
};

export type LookItem = {
  readonly id: string;
  readonly verb: LookVerb;
  /** The display path (a directory ends in `/`), or the pattern or query. */
  readonly label: string;
  /** The raw path to open. Empty for a search, which opens its result. */
  readonly path: string;
  /** Where a search looked, as a display path. */
  readonly scope?: string;
  /** What the sidebar shows: the file read in full, the listing, the matches; the failure on a failed call. */
  readonly text?: string;
  readonly outcome: ToolOutcome;
};

/** A run of read-family calls, said as one ambient line per verb. */
export type ReadLineCell = {
  readonly kind: "reads";
  readonly id: string;
  readonly items: readonly LookItem[];
  readonly receipts?: readonly ToolCell[];
};

/** A `context_recall` that reached back into a non-read tool call from an earlier turn. */
export type RevisitCell = {
  readonly kind: "revisit";
  readonly id: string;
  readonly turnId: string;
  readonly prompt: string;
  readonly outcome: ToolOutcome;
};

export type TapeBodyCell = Exclude<TapeCell, { kind: "progress" | "round" | "settle" | "memory" }>;

/** How a spawned agent's call ended. A running background call already holds an `ok` ack, so this reads the call's own outcome. */
export type AgentOutcome = "live" | "ok" | "failed" | "cancelled";

export type MemoryKind = "tingle" | "offload";

export type MemoryDisposition = "hit" | "miss" | "retained" | "empty";

/** A memory bot call (`tingle` / `offload`), rendered in the right annotation lane instead of as an agent. */
export type MemoryCell = {
  readonly kind: "memory";
  readonly id: string;
  readonly memoryKind: MemoryKind;
  readonly sessionId: string;
  readonly spec: string;
  readonly prompt: string;
  readonly background: boolean;
  readonly call?: ToolCallDescriptor;
  readonly outcome: AgentOutcome;
  readonly disposition?: MemoryDisposition;
  /** Extracted recalled memory text for a settled `tingle` hit. */
  readonly recalled?: string;
  readonly detail?: string;
};

/** An agent this session spawned. Its note follows the call that sent it and holds to the top of the tape while the round scrolls. */
export type AgentCell = {
  readonly kind: "agent";
  readonly id: string;
  readonly sessionId: string;
  readonly spec: string;
  /** The spawn message's first line; the worker's own title wins when it has one. */
  readonly message: string;
  /** A background call returns at once; its result comes back later as a notification. */
  readonly background: boolean;
  readonly call?: ToolCallDescriptor;
  readonly outcome: AgentOutcome;
  /** Exact terminal result or failure reason, separate from the delegated brief. */
  readonly detail?: string;
};

export type ProgressItem = {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
};

export type TapeCell =
  | { readonly kind: "round"; readonly id: string; readonly model?: string; readonly connection?: string }
  | {
      readonly kind: "user";
      readonly id: string;
      readonly text: string;
      /** Picture identity. Omitted on a hand-built cell that has no pictures. */
      readonly visuals?: readonly UserVisualIdentity[];
      /** File attachment identity. Omitted on a hand-built cell that has no attachments. */
      readonly attachments?: readonly UserAttachmentIdentity[];
    }
  | { readonly kind: "speech"; readonly id: string; readonly text: string; readonly thought: string }
  | ToolCell
  | ReadLineCell
  | RevisitCell
  | AgentCell
  | MemoryCell
  /** Background results this round took in: where those agents' spans close. */
  | { readonly kind: "settle"; readonly id: string; readonly calls: readonly string[] }
  | {
      readonly kind: "progress";
      readonly id: string;
      readonly title: string;
      readonly description: string;
      readonly items: readonly ProgressItem[];
    };

export function turnsOldestFirst(root: SessionRoot): SessionTurn[] {
  const stack: SessionTurn[] = [];
  let cursor: unknown = root.head;
  while (cursor instanceof SessionTurn) {
    stack.push(cursor);
    cursor = cursor.turnTail;
  }
  stack.reverse();
  return stack;
}

export { NEW_CONVERSATION, rowTitle } from "./row-title.js";

/** `Image N · mime · width×height`, plus a resize and a source path when the turn stored them. */
export function userPictureLine(
  index: number,
  visual: UserVisualIdentity,
  copy?: { readonly imageNumberPrefix?: string; readonly imageResizedFromPrefix?: string },
): string {
  const imagePrefix = copy?.imageNumberPrefix ?? "Image";
  const resizedPrefix = copy?.imageResizedFromPrefix ?? "resized from";
  const parts = [`${imagePrefix} ${index + 1}`, visual.mime, `${visual.width}×${visual.height}`];
  if (visual.resizedFrom != null) {
    parts.push(`${resizedPrefix} ${visual.resizedFrom.width}×${visual.resizedFrom.height}`);
  }
  if (visual.sourcePath != null && visual.sourcePath !== "") parts.push(visual.sourcePath);
  return parts.join(" · ");
}

/**
 * One turn, reduced on its own. A later turn starts from a cleared file map.
 * `blobs` serves the text a file mutation's prior keeps in a blob; omitted, the dial's seated cache does.
 */
export function projectUserTurn(turn: SessionTurn, projectPath: string, blobs?: BlobPeek): TapeCell[] {
  const cells: SessionEvent[] = [{ kind: "turn", id: turn.uuid }];
  const prompt = String(turn.prompt).trim();
  const visuals = turn.visuals;
  const attachments = turn.attachments;
  if (prompt !== "" || visuals.length > 0 || attachments.length > 0) {
    cells.push({
      kind: "user",
      id: `${turn.uuid}:user`,
      text: prompt,
      visuals,
      ...(attachments.length === 0 ? {} : { attachments }),
    });
  }
  const tools: ToolCallJob[] = [];
  let roundId = `${turn.uuid}:round`;
  let roundModel = "";
  let roundConnection = "";
  let roundCells: TapeCell[] = [];
  const flushRound = (): void => {
    if (roundCells.length === 0) return;
    cells.push({ kind: "round", id: roundId, model: roundModel, connection: roundConnection });
    // Metadata describes the entire completion round, even when its tool
    // runs last or is nested inside a Scheme program. Last update wins.
    const marks = roundCells.filter((cell) => cell.kind === "progress");
    const merged = mergeProgress(marks);
    if (merged != null) cells.push({ ...merged, id: `${roundId}:title` });
    cells.push(...dedupeRevisits(roundCells.filter((cell) => cell.kind !== "progress")));
    roundCells = [];
  };
  for (const chunk of [...turn.doneWork, ...turn.queue]) {
    try {
      projectChunk(chunk);
    } catch (error) {
      // One unreadable job is one failed row, not a blank tape.
      roundCells.push({
        kind: "tool",
        id: chunk.uuid,
        summary: "unreadable step",
        systemKind: "unreadable-step",
        outcome: "failed",
        body: { kind: "text", text: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  // A turn that broke says why, as a failed row at the end of its tape.
  if (turn.broke !== "") {
    roundCells.push({
      kind: "tool",
      id: `${turn.uuid}:broke`,
      summary: "turn stopped",
      turnStop: turn.broke,
      systemKind: "turn-stopped",
      outcome: "failed",
      body: { kind: "text", text: turn.broke },
    });
  }
  flushRound();
  return foldReads(reduceSession(cells, projectPath), projectPath);

  function projectChunk(chunk: (typeof turn.doneWork)[number]): void {
    if (chunk instanceof CompletionJob) {
      flushRound();
      roundId = chunk.uuid;
      roundModel = chunk.expectation.model.trim();
      roundConnection = chunk.expectation.connectionId;
      const expectation = chunk.expectation;
      const report = expectation.isDone ? null : expectation.report;
      const text = (report?.text ?? expectation.responseText).trim();
      const thought = (report?.thought ?? expectation.responseThought).trim();
      if (text !== "" || thought !== "") {
        roundCells.push({ kind: "speech", id: chunk.uuid, text, thought });
      }
      const meta = roundFactsOfCompletion(expectation).metadata;
      if (meta !== null) {
        roundCells.push({ kind: "progress", id: `${chunk.uuid}:meta`, ...meta, items: [] });
      }
      if (expectation.outcome === "failed") {
        const interrupted = expectation.endCause === "crash";
        const defaultBodyFallback = !expectation.endDetail && !expectation.failReason;
        roundCells.push({
          kind: "tool",
          id: `${chunk.uuid}:failure`,
          summary: interrupted ? "Model request interrupted" : "Model request failed",
          systemKind: interrupted ? "model-interrupted" : "model-failed",
          ...(defaultBodyFallback ? { defaultBodyFallback: true } : {}),
          outcome: "failed",
          body: {
            kind: "text",
            text:
              expectation.endDetail ||
              expectation.failReason ||
              "The model request did not complete. Resume the turn to try again.",
          },
        });
      }
    } else if (chunk instanceof ToolCallJob) {
      pushTool(roundCells, chunk, tools, projectPath, blobs, turn);
    } else if (chunk instanceof ProgrammaticJob) {
      const nested = schemeProgramCells(chunk, projectPath, tools, blobs, turn);
      // A program that only signals context_need, suppressed context_recall, or completed schema/model queries has no tape row.
      if (
        (chunk.toolCalls.length > 0 || chunk.declaredFacts.length > 0) &&
        nested.length === 0 &&
        chunk.toolCalls.every(
          (tool) => tool.name === CONTEXT_NEED_TOOL_NAME || tool.name === CONTEXT_RECALL_TOOL_NAME,
        ) &&
        chunk.declaredFacts.every((fact) => fact.type === "context-need")
      ) {
        return;
      }
      if (
        chunk.completed &&
        chunk.outcomeSnap?.ok === true &&
        chunk.toolCalls.length === 0 &&
        schemeSideChannelOnly(chunk.expr)
      ) {
        return;
      }
      if (schemeProgramUnwrap(chunk, nested.length)) {
        roundCells.push(...nested);
        return;
      }
      const nestedMark = mergeProgress(nested.filter((cell) => cell.kind === "progress"));
      if (nestedMark != null) roundCells.push(nestedMark);
      const nestedMemories = nested.filter((cell) => cell.kind === "memory");
      if (nestedMemories.length > 0) roundCells.push(...nestedMemories);
      const outcome = outcomeOf(chunk.completed, chunk.outcomeSnap);
      // Agents the program spawned follow its row on the tape, not inside its receipt:
      // the list of sent workers reads directly under the call that sent them.
      roundCells.push(
        {
          kind: "tool",
          id: chunk.uuid,
          summary: schemeSummary(chunk),
          outcome,
          running: !chunk.completed,
          call: {
            name: chunk.toolName.trim() || "scheme_repl",
            args: chunk.args,
            completed: chunk.completed,
            outcome,
            outcomeSnap: chunk.outcomeSnap,
            genericBody: false,
          },
          body: schemeReceipt(chunk),
          nested: nested.filter((cell) => cell.kind !== "agent" && cell.kind !== "memory"),
          ...(chunk.toolCalls.length > 0 ? { program: chunk } : {}),
        },
        ...nested.filter((cell) => cell.kind === "agent"),
      );
    } else if (chunk instanceof TurnNotificationChunk) {
      const calls = chunk.notifications
        .filter((note) => note.result && note.parent instanceof CallJob)
        .map((note) => (note.parent as CallJob).uuid);
      if (calls.length > 0) roundCells.push({ kind: "settle", id: chunk.uuid, calls });
    }
  }
}

/** Inner tape cells emitted by a programmatic job's tool invocations (side-channel calls may emit none). */
export function schemeProgramCells(
  program: ProgrammaticJob,
  projectPath = "",
  tools: ToolCallJob[] = [],
  blobs?: BlobPeek,
  turn?: SessionTurn,
): TapeCell[] {
  const nested: TapeCell[] = [];
  for (const tool of program.toolCalls) pushTool(nested, tool, tools, projectPath, blobs, turn);
  for (const [index, fact] of program.declaredFacts.entries()) {
    if (fact.type === "metadata-updated") {
      nested.push({
        kind: "progress",
        id: `${program.uuid}:meta:${index}`,
        title: fact.title,
        description: fact.description,
        items: [],
      });
    }
  }
  return nested;
}

export function tapeCells(root: SessionRoot, blobs?: BlobPeek): TapeCell[] {
  return turnsOldestFirst(root).flatMap((turn) => projectUserTurn(turn, root.path, blobs));
}

/** Metadata annotates its round (legacy ToolCallJob fallback). */
export function metadataMark(job: ToolCallJob): {
  readonly title: string;
  readonly description: string;
  readonly items: readonly ProgressItem[];
} | null {
  if (job.name !== UPDATE_METADATA_TOOL_NAME) return null;
  const parsed = parseUpdateMetadataArgs(job.args);
  return parsed === null ? null : { ...parsed, items: [] };
}

const CONTEXT_RECALL_TOOL_NAME = "context_recall";
const READ_FAMILY_TOOLS = new Set(["read_file", "list_dir", "grep", "glob", "fff_search"]);
const REVISIT_PROMPT_MAX_CHARS = 96;
const MIN_RECALL_PREFIX = 4;

function clampSingleLine(text: string, maxChars: number): string {
  const flat = text.replaceAll(/\s+/g, " ").trim();
  if (flat === "") return "";
  const chars = [...flat];
  if (chars.length <= maxChars) return flat;
  const prefix = chars.slice(0, maxChars - 1).join("");
  const boundary = prefix.lastIndexOf(" ");
  return `${(boundary > maxChars * 0.5 ? prefix.slice(0, boundary) : prefix).trimEnd()}…`;
}

type ResolvedRecall =
  | { readonly kind: "same-turn" }
  | { readonly kind: "read-family" }
  | { readonly kind: "earlier-turn"; readonly turnId: string; readonly prompt: string }
  | { readonly kind: "unknown" };

function collectTurnJobs(turn: SessionTurn): Array<ToolCallJob | ProgrammaticJob> {
  const out: Array<ToolCallJob | ProgrammaticJob> = [];
  const seen = new Set<ToolCallJob | ProgrammaticJob>();
  const visit = (job: ToolCallJob | ProgrammaticJob): void => {
    if (seen.has(job)) return;
    seen.add(job);
    out.push(job);
    if (job instanceof ProgrammaticJob) {
      for (const inner of job.toolCalls) visit(inner);
    }
    for (const child of job.children) {
      if (child instanceof ToolCallJob || child instanceof ProgrammaticJob) visit(child);
    }
  };
  for (const chunk of [...turn.doneWork, ...turn.queue]) {
    if (chunk instanceof ToolCallJob || chunk instanceof ProgrammaticJob) visit(chunk);
  }
  return out;
}

function reachableTurnsFrom(head: SessionTurn): SessionTurn[] {
  const out: SessionTurn[] = [];
  for (let cell: unknown = head; cell instanceof SessionTurn && !out.includes(cell); cell = cell.turnTail) {
    out.push(cell);
  }
  return out;
}

function resolveRecallRef(currentTurn: SessionTurn, rawRef: string): ResolvedRecall {
  let ref = rawRef.trim();
  if (ref === "") return { kind: "unknown" };
  const turns = reachableTurnsFrom(currentTurn);
  const earlierOutcome = (targetTurn: SessionTurn): ResolvedRecall =>
    targetTurn === currentTurn
      ? { kind: "same-turn" }
      : {
          kind: "earlier-turn",
          turnId: targetTurn.uuid,
          prompt: clampSingleLine(String(targetTurn.prompt), REVISIT_PROMPT_MAX_CHARS),
        };

  for (let hop = 0; hop < 4; hop += 1) {
    if (ref.startsWith("visual:")) {
      const id = ref.slice("visual:".length);
      for (const candidate of turns) {
        if (candidate.visuals.some((visual) => visual.id === id)) return earlierOutcome(candidate);
      }
      return { kind: "unknown" };
    }
    if (ref.startsWith("agent:")) {
      const workerId = ref.slice("agent:".length);
      for (const candidate of turns) {
        for (const job of collectTurnJobs(candidate)) {
          if (job instanceof CallJob && job.workerSessionId === workerId) return earlierOutcome(candidate);
        }
      }
      return { kind: "unknown" };
    }
    if (!ref.startsWith("job:")) return { kind: "unknown" };
    const isLog = ref.endsWith("#log");
    const prefix = ref.slice("job:".length).replace(/#(?:args|log)$/, "");
    if (prefix.length < MIN_RECALL_PREFIX) return { kind: "unknown" };
    const hits: Array<{ readonly turn: SessionTurn; readonly job: ToolCallJob | ProgrammaticJob }> = [];
    for (const candidate of turns) {
      for (const job of collectTurnJobs(candidate)) {
        if (job.uuid.startsWith(prefix)) hits.push({ turn: candidate, job });
      }
    }
    if (hits.length !== 1) return { kind: "unknown" };
    const { turn: targetTurn, job: targetJob } = hits[0]!;
    if (!isLog && targetJob instanceof ToolCallJob && targetJob.name === CONTEXT_RECALL_TOOL_NAME) {
      const inner = targetJob.argString("ref");
      if (inner === "") return { kind: "unknown" };
      ref = inner;
      continue;
    }
    if (targetTurn === currentTurn) return { kind: "same-turn" };
    if (!isLog && targetJob instanceof ToolCallJob && READ_FAMILY_TOOLS.has(targetJob.name)) {
      return { kind: "read-family" };
    }
    return earlierOutcome(targetTurn);
  }
  return { kind: "unknown" };
}

function mergeRevisitOutcome(a: ToolOutcome, b: ToolOutcome): ToolOutcome {
  if (a === "failed" || b === "failed") return "failed";
  if (a === "live" || b === "live") return "live";
  return "ok";
}

/** Deduplicate paged or repeated recalls of the same earlier turn within a single round. */
function dedupeRevisits(cells: readonly TapeCell[]): TapeCell[] {
  const out: TapeCell[] = [];
  const indexByTurn = new Map<string, number>();
  for (const cell of cells) {
    if (cell.kind !== "revisit") {
      out.push(cell);
      continue;
    }
    const existingIndex = indexByTurn.get(cell.turnId);
    if (existingIndex === undefined) {
      indexByTurn.set(cell.turnId, out.length);
      out.push(cell);
    } else {
      const prev = out[existingIndex] as RevisitCell;
      out[existingIndex] = { ...prev, outcome: mergeRevisitOutcome(prev.outcome, cell.outcome) };
    }
  }
  return out;
}

/** One note per round. The latest title wins. */
export function mergeProgress(
  marks: readonly Extract<TapeCell, { kind: "progress" }>[],
): Extract<TapeCell, { kind: "progress" }> | null {
  let title = "";
  let description = "";
  const items: ProgressItem[] = [];
  for (const mark of marks) {
    if (mark.title !== "") {
      title = mark.title;
      description = mark.description;
    }
    items.push(...mark.items);
  }
  const head = marks.at(0);
  if (head === undefined || (title === "" && items.length === 0)) return null;
  return { kind: "progress", id: head.id, title, description, items };
}

/** Consecutive read-family rows collapse into one line; the same look twice is said once. Any other tool splits the run. */
function foldReads(cells: readonly TapeCell[], projectPath: string): TapeCell[] {
  const folded: TapeCell[] = [];
  let run: LookItem[] = [];
  let receipts: ToolCell[] = [];
  const seen = new Set<string>();
  const flush = (): void => {
    const head = run.at(0);
    if (head !== undefined) folded.push({ kind: "reads", id: head.id, items: run, receipts });
    run = [];
    receipts = [];
    seen.clear();
  };
  for (const cell of cells) {
    if (cell.kind === "tool" && cell.look != null) {
      const item = lookItem(cell, cell.look, projectPath);
      receipts.push(cell);
      const key = `${item.verb}\0${item.label}\0${item.scope ?? ""}`;
      if (!seen.has(key)) run.push(item);
      seen.add(key);
      continue;
    }
    flush();
    if (cell.kind === "tool") {
      const nested = cell.nested == null ? cell : { ...cell, nested: foldReads(cell.nested, projectPath) };
      folded.push(shownDiff(nested, projectPath));
    } else {
      folded.push(cell);
    }
  }
  flush();
  return folded;
}

function lookItem(cell: ToolCell, look: Look, projectPath: string): LookItem {
  const shown = look.target === "" ? "." : displayPath(projectPath, look.target);
  const label = !look.dir ? shown : shown === "." || shown === "" ? "./" : shown.endsWith("/") ? shown : `${shown}/`;
  const scope = look.scope === "" ? "" : displayPath(projectPath, look.scope);
  // A full read carries its bytes; a partial one opens from disk. A listing, matches, or failure is the result text.
  const body = cell.body;
  const result = body.kind === "text" || body.kind === "markdown" || body.kind === "code" ? body.text : "";
  const text =
    cell.outcome === "ok" && look.verb === "read" && !look.dir
      ? cell.file?.kind === "read"
        ? cell.file.content
        : undefined
      : result === ""
        ? undefined
        : result;
  return {
    id: cell.id,
    verb: look.verb,
    label: look.verb === "read" ? label : look.target,
    path: look.verb === "read" ? look.target || "." : "",
    ...(scope === "" || scope === "." ? {} : { scope }),
    ...(text === undefined ? {} : { text }),
    outcome: cell.outcome,
  };
}

/** The read family, as tool-behavior guards it: these calls only look. */
function lookOf(job: ToolCallJob): Look | undefined {
  const scope = job.argString("cwd") || job.argString("path");
  const search = (verb: LookVerb, target: string): Look | undefined =>
    target.trim() === "" ? undefined : { verb, target, dir: false, scope };
  switch (job.name) {
    case "read_file": {
      const path = job.argString("path");
      return path === "" ? undefined : { verb: "read", target: path, dir: false, scope: "" };
    }
    case "list_dir":
      return { verb: "read", target: job.argString("path"), dir: true, scope: "" };
    case "grep":
      return search("search", job.argString("pattern"));
    case "glob":
      return search("find", job.argString("pattern"));
    case "fff_search":
      return search("find", job.argString("query"));
    default:
      return undefined;
  }
}

/** Display only. The reducer's file key stays the raw path. */
function shownDiff(cell: ToolCell, projectPath: string): ToolCell {
  if (cell.body.kind !== "diff") return cell;
  return { ...cell, body: { ...cell.body, path: displayPath(projectPath, cell.body.path) } };
}

function pushTool(
  cells: TapeCell[],
  job: ToolCallJob,
  tools: ToolCallJob[],
  projectPath: string,
  blobs?: BlobPeek,
  turn?: SessionTurn,
): void {
  if (job instanceof CallJob) {
    const memoryKind = memoryKindOf(job);
    if (memoryKind !== null) {
      cells.push(memoryCell(job, memoryKind));
      return;
    }
    cells.push(agentCell(job));
    return;
  }
  const mark = metadataMark(job);
  if (mark != null) {
    cells.push({ kind: "progress", id: job.uuid, ...mark });
    return;
  }
  const outcome = outcomeOf(job.completed, job.outcomeSnap);
  if (job.name === CONTEXT_RECALL_TOOL_NAME && turn !== undefined && outcome !== "failed") {
    const resolved = resolveRecallRef(turn, job.argString("ref"));
    if (resolved.kind === "same-turn" || resolved.kind === "read-family") return;
    if (resolved.kind === "earlier-turn") {
      cells.push({
        kind: "revisit",
        id: job.uuid,
        turnId: resolved.turnId,
        prompt: resolved.prompt,
        outcome,
      });
      return;
    }
  }
  if (job.name === UPDATE_METADATA_TOOL_NAME || job.name === CONTEXT_NEED_TOOL_NAME) {
    return;
  }
  const look = lookOf(job);
  const receipt = toolReceiptWithKind(job, tools, projectPath, blobs);
  const mcpFields =
    job instanceof MCPToolJob
      ? {
          ...(job.connectionKey.trim() !== "" ? { connectionKey: job.connectionKey } : {}),
          ...(job.serverToolName.trim() !== "" ? { serverToolName: job.serverToolName } : {}),
        }
      : {};
  const existedField =
    job instanceof FileMutateToolJob && typeof job.existed === "boolean" ? { existed: job.existed } : {};
  cells.push({
    kind: "tool",
    id: job.uuid,
    summary: toolSummary(job),
    outcome,
    body: receipt.body,
    file: fileFact(job, blobs),
    call: {
      name: job.name,
      args: job.args,
      completed: job.completed,
      outcome,
      outcomeSnap: job.outcomeSnap,
      genericBody: receipt.genericBody,
      ...mcpFields,
      ...existedField,
    },
    ...(look === undefined ? {} : { look }),
  });
  tools.push(job);
}

/** The verb and its object, shared by the tape row and the approval cover. */
export function toolSummary(job: ToolCallJob): string {
  const args = job.args;
  const object = firstString(args, ["command", "path", "file_path", "pattern", "query", "url"]);
  return object === "" ? job.name : `${job.name} ${object}`;
}

function firstString(args: Readonly<Record<string, unknown>> | null, keys: readonly string[]): string {
  if (args == null) return "";
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return "";
}

export { type ToolBody } from "./tool-receipt.js";

export function memoryKindOf(job: CallJob): MemoryKind | null {
  if (job.name === "tingle" || job.name === "offload") return job.name;
  return null;
}

function parseMemoryOutcome(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof parsed === "string") {
    const trimmed = parsed.trim();
    if (trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return null;
      }
    }
  }
  return parsed != null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function memoryDispositionOf(parsed: Record<string, unknown> | null): MemoryDisposition | undefined {
  if (parsed == null) return undefined;
  const kind = parsed.kind;
  if (kind === "hit" || kind === "miss" || kind === "retained" || kind === "empty") {
    return kind;
  }
  return undefined;
}

function recalledMemoryText(value: unknown, parsed: Record<string, unknown> | null): string | undefined {
  if (parsed != null && parsed.kind === "hit" && parsed.pack != null && typeof parsed.pack === "object") {
    const items = (parsed.pack as { items?: unknown }).items;
    if (Array.isArray(items)) {
      const parts: string[] = [];
      for (const item of items) {
        if (item == null || typeof item !== "object") continue;
        const rec = item as { summary?: unknown; snippet?: unknown };
        const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
        const snippet = typeof rec.snippet === "string" ? rec.snippet.trim() : "";
        if (summary !== "" && snippet !== "" && snippet !== summary) {
          parts.push(snippet.startsWith(summary) ? snippet : `${summary}\n${snippet}`);
        } else if (summary !== "" || snippet !== "") {
          parts.push(summary || snippet);
        }
      }
      const joined = parts.join("\n\n").trim();
      if (joined !== "") return joined;
    }
  }
  if (parsed == null && typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "") return trimmed;
  }
  return undefined;
}

export function memoryCell(job: CallJob, memoryKind: MemoryKind): MemoryCell {
  const prompt = (
    memoryKind === "tingle"
      ? job.argString("prompt") || job.argString("message")
      : job.argString("guidance") || job.argString("prompt") || job.argString("message")
  ).trim();
  const spec =
    (job instanceof BotCallJob ? job.botName.trim() : "") ||
    job.argString("spec").trim() ||
    (job instanceof AgentCallJob ? job.faceName.trim() : "") ||
    memoryKind;
  const failure = job.outcome instanceof FailureOutcome ? job.outcome : null;
  const success = job.outcome instanceof SuccessfulOutcome ? job.outcome : null;
  const parsed = success == null ? null : parseMemoryOutcome(success.value);
  const disposition = memoryDispositionOf(parsed);
  const recalled =
    memoryKind === "tingle" && success != null && disposition !== "miss"
      ? recalledMemoryText(success.value, parsed)
      : undefined;
  const detail =
    failure?.message.trim() ||
    (success?.value == null
      ? ""
      : typeof success.value === "string"
        ? success.value
        : JSON.stringify(success.value, null, 2));
  return {
    kind: "memory",
    id: job.uuid,
    memoryKind,
    sessionId: job.workerSessionId.trim(),
    spec,
    prompt,
    background: job.background,
    call: {
      name: job.name,
      args: job.args,
      completed: job.completed,
      outcome: outcomeOf(job.completed, job.outcomeSnap),
      outcomeSnap: job.outcomeSnap,
      genericBody: false,
    },
    ...(disposition === undefined ? {} : { disposition }),
    ...(recalled === undefined ? {} : { recalled }),
    ...(detail === "" ? {} : { detail }),
    outcome: !job.completed
      ? "live"
      : job.cancelled || failure?.code === "cancelled"
        ? "cancelled"
        : job.outcome instanceof FailureOutcome
          ? "failed"
          : "ok",
  };
}

export type MemoryFace = {
  readonly heading: string;
  readonly prompt: string;
  readonly title: string;
  readonly description: string;
  readonly state: AgentState;
};

/** Optional localized strings for {@link memoryFace}. */
export interface MemoryFaceCopy {
  readonly memoryRecallLiveHeading?: string;
  readonly memoryRecallHitHeading?: string;
  readonly memoryRecallMissHeading?: string;
  readonly memoryRecallFailedHeading?: string;
  readonly memoryRecallCancelledHeading?: string;
  readonly memoryOffloadLiveHeading?: string;
  readonly memoryOffloadSavedHeading?: string;
  readonly memoryOffloadEmptyHeading?: string;
  readonly memoryOffloadFailedHeading?: string;
  readonly memoryOffloadCancelledHeading?: string;
  readonly askingApprovalStatus?: string;
  readonly askingQuestionStatus?: string;
}

/** Right-lane projection of a `tingle`/`offload` call: live progress while running, concise result once settled. */
export function memoryFace(
  cell: MemoryCell,
  glance: TranscriptSessionGlance | null,
  copy: MemoryFaceCopy = {},
): MemoryFace {
  const asking =
    cell.outcome === "live" &&
    glance != null &&
    (glance.asking || glance.unfinished === "ask" || glance.unfinished === "question");
  const state: AgentState = asking ? "asking" : cell.outcome;
  const active = state === "live" || state === "asking";
  const heading =
    cell.memoryKind === "tingle"
      ? active
        ? copy.memoryRecallLiveHeading || "Trying to recall"
        : state === "failed"
          ? copy.memoryRecallFailedHeading || "Recall failed"
          : state === "cancelled"
            ? copy.memoryRecallCancelledHeading || "Recall cancelled"
            : cell.disposition === "miss"
              ? copy.memoryRecallMissHeading || "Recalled nothing about"
              : copy.memoryRecallHitHeading || "Recalled"
      : active
        ? copy.memoryOffloadLiveHeading || "Saving to memory"
        : state === "failed"
          ? copy.memoryOffloadFailedHeading || "Memory save failed"
          : state === "cancelled"
            ? copy.memoryOffloadCancelledHeading || "Memory save cancelled"
            : cell.disposition === "empty"
              ? copy.memoryOffloadEmptyHeading || "Nothing saved"
              : copy.memoryOffloadSavedHeading || "Saved to memory";
  if (!active) {
    const prompt =
      cell.memoryKind === "tingle" && state === "ok" && cell.disposition !== "miss"
        ? (cell.recalled ?? "")
        : cell.prompt;
    return {
      heading,
      prompt,
      title: "",
      description: "",
      state,
    };
  }
  const description =
    state === "asking"
      ? glance?.unfinished === "question"
        ? glance.questionLine?.trim() || copy.askingQuestionStatus || "has a question"
        : glance?.askLine?.trim() || copy.askingApprovalStatus || "awaiting approval"
      : (glance?.status?.trim() ?? "");
  return {
    heading,
    prompt: cell.prompt,
    title: glance?.title?.trim() ?? "",
    description,
    state,
  };
}

export function agentCell(job: CallJob): AgentCell {
  const message = job instanceof AgentCallJob ? job.description : job.argString("message");
  const spec = job.argString("spec").trim() || (job instanceof AgentCallJob ? job.faceName.trim() : "");
  const failure = job.outcome instanceof FailureOutcome ? job.outcome : null;
  const success = job.outcome instanceof SuccessfulOutcome ? job.outcome : null;
  const detail =
    failure?.message.trim() ||
    (success?.value == null
      ? ""
      : typeof success.value === "string"
        ? success.value
        : JSON.stringify(success.value, null, 2));
  return {
    kind: "agent",
    id: job.uuid,
    sessionId: job.workerSessionId.trim(),
    spec,
    message:
      message
        .split(/\r?\n/)
        .find((line) => line.trim() !== "")
        ?.trim() ?? "",
    background: job.background,
    call: {
      name: job.name,
      args: job.args,
      completed: job.completed,
      outcome: outcomeOf(job.completed, job.outcomeSnap),
      outcomeSnap: job.outcomeSnap,
      genericBody: false,
    },
    ...(detail === "" ? {} : { detail }),
    outcome: !job.completed
      ? "live"
      : job.cancelled || failure?.code === "cancelled"
        ? "cancelled"
        : job.outcome instanceof FailureOutcome
          ? "failed"
          : "ok",
  };
}

export type AgentState = AgentOutcome | "asking";

export type AgentFace = {
  readonly name: string;
  readonly model: string;
  readonly task: string;
  readonly status: string;
  readonly state: AgentState;
};

/** Optional localized fallback status strings for {@link agentFace}. */
export interface AgentFaceCopy {
  readonly defaultName?: string;
  readonly workingStatus?: string;
  readonly cancelledStatus?: string;
  readonly failedStatus?: string;
  readonly completedStatus?: string;
  readonly askingApprovalStatus?: string;
  readonly askingQuestionStatus?: string;
}

/** The note: who, on which model, doing what, and how it is going. The live half is the kernel's glance of the worker. */
export function agentFace(
  cell: AgentCell,
  glance: TranscriptSessionGlance | null,
  copy: AgentFaceCopy = {},
): AgentFace {
  const asking =
    cell.outcome === "live" &&
    glance != null &&
    (glance.asking || glance.unfinished === "ask" || glance.unfinished === "question");
  const state: AgentState = asking ? "asking" : cell.outcome;
  // State is written in words as well as shown by the note marker.
  const status =
    state === "asking"
      ? glance?.unfinished === "question"
        ? glance.questionLine?.trim() || copy.askingQuestionStatus || "has a question"
        : glance?.askLine?.trim() || copy.askingApprovalStatus || "awaiting approval"
      : state === "live"
        ? glance?.status?.trim() || copy.workingStatus || "Working"
        : state === "cancelled"
          ? copy.cancelledStatus || "Cancelled"
          : state === "failed"
            ? copy.failedStatus || "Failed"
            : copy.completedStatus || "Completed";
  return {
    name: cell.spec || glance?.specName?.trim() || copy.defaultName || "agent",
    model: glance?.model?.trim() ?? "",
    task: glance?.title?.trim() || cell.message,
    status,
    state,
  };
}
