/**
 * Frozen worlds for stories: real reactive documents built locally, the way the
 * daemon would have left them, and a dial that serves them without a socket.
 *
 * A world is plain construction. Build the models, bootstrap each document,
 * and hand the dial the result; nothing here imitates the reducer or the
 * daemon's timing. A story that wants a later state mutates the same models.
 */
import type { RegionGraph } from "@here.build/arrival-provenance";
import { ConnectionSpec, DriverSpec } from "@inhuman.tools/harness-model/expectations";
import type { HarnessClient, PlaneClient } from "@inhuman.tools/harness-peer/client";
import { prompt } from "@inhuman.tools/harness-commons";
import type {
  ConnectionRow,
  KernelRow,
  PendingApprovalRow,
  ProjectRow,
  ScmResourceRow,
  SessionSummaryRow,
  StoredGrantRow,
} from "@inhuman.tools/harness-contract";
import {
  AgentCallJob,
  AgentCallNotification,
  CompletionExpectation,
  CompletionJob,
  FailureOutcome,
  FileMutateToolJob,
  InstalledPlugin,
  BotSpec,
  KernelDocument,
  KernelRoot,
  ProgrammaticJob,
  SessionOverview,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SuccessfulOutcome,
  SystemToolJob,
  type ToolCallJob,
  TurnNotificationChunk,
  TurnPromptChunk,
  type SessionUnfinished,
  type TurnChunk,
} from "@inhuman.tools/harness-model";
import { layerConfig, resolvedTip, withClassMode } from "@inhuman.tools/harness-model/session";
import { ProjectDocument, type BlobAssetPort } from "@inhuman.tools/harness-peer";
import { turnsOldestFirst } from "@inhuman.tools/harness-transcript/tape-read";
import type { AttachmentAssetPort, VisualAssetPort } from "@inhuman.tools/harness-ui";
import type { FlowResult, FlowStep } from "@inhuman.tools/rpc/flow";
import type { LocalContract } from "@inhuman.tools/rpc/local";
import {
  KernelProjectionView,
  LiveShape,
  ProjectProjectionView,
  type ActiveSessionIndexName,
  type GrantIndexName,
  type PendingApprovalIndexName,
  type ProjectIndexName,
  type RecentSessionIndexName,
  type ScmResourceIndexName,
} from "@inhuman.tools/scope-plane";
import { autorun, computed, makeObservable, observable, runInAction } from "mobx";

import { serveWorkflow, type WorkflowRun } from "../../../../ui/harness-transcript/stories/workflow-world.js";
import type { Dial, DialContour, Link } from "../client/dial.js";
import type { RouteTarget } from "../shell/path.js";

export const PROJECT = "/Users/ada/work/harness";
export const OTHER_PROJECT = "/Users/ada/work/kley";

/* Jobs: one builder per thing a turn can hold. */

type ToolOptions = {
  /** The result text. Omit with `live` for a call still running. */
  readonly result?: string;
  readonly value?: unknown;
  readonly failed?: boolean;
  readonly live?: boolean;
};

function outcome(options: ToolOptions): string | null {
  if (options.live === true) return null;
  if (options.value !== undefined) return JSON.stringify({ ok: options.failed !== true, value: options.value });
  return JSON.stringify({ ok: options.failed !== true, text: options.result ?? "" });
}

export function tool(name: string, args: Record<string, unknown>, options: ToolOptions = {}): SystemToolJob {
  return new SystemToolJob({
    name,
    argsJson: JSON.stringify(args),
    completed: options.live !== true,
    outcomeJson: outcome(options),
  });
}

export const read = (path: string, text: string, options: Omit<ToolOptions, "result"> = {}) =>
  tool("read_file", { path }, { ...options, result: text });
export const listDir = (path: string, entries: readonly string[]) =>
  tool("list_dir", { path }, { result: entries.join("\n") });
export const grep = (pattern: string, matches: readonly string[], options: { path?: string } & ToolOptions = {}) =>
  tool(
    "grep",
    { pattern, ...(options.path == null ? {} : { path: options.path }) },
    { result: matches.join("\n"), ...options },
  );
export const glob = (pattern: string, paths: readonly string[], options: ToolOptions = {}) =>
  tool("glob", { pattern }, { result: paths.join("\n"), ...options });

export function shell(
  command: string,
  output: string,
  options: { readonly exitCode?: number; readonly cwd?: string; readonly live?: boolean } = {},
): SystemToolJob {
  return tool(
    "shell",
    { command, ...(options.cwd == null ? {} : { cwd: options.cwd }) },
    options.live === true
      ? { live: true }
      : {
          value: { stdout: output, stderr: "", exitCode: options.exitCode ?? 0 },
          failed: (options.exitCode ?? 0) !== 0,
        },
  );
}

export function edit(
  path: string,
  prior: string,
  oldString: string,
  newString: string,
  options: { readonly live?: boolean } = {},
): FileMutateToolJob {
  return new FileMutateToolJob({
    name: "edit_file",
    argsJson: JSON.stringify({ path, old_string: oldString, new_string: newString }),
    completed: options.live !== true,
    outcomeJson: options.live === true ? null : JSON.stringify({ ok: true, text: `edited ${path}` }),
    existed: true,
    priorContent: prior,
  });
}

export function write(
  path: string,
  content: string,
  options: { readonly prior?: string; readonly failed?: string } = {},
) {
  return new FileMutateToolJob({
    name: "write_file",
    argsJson: JSON.stringify({ path, content }),
    completed: true,
    outcomeJson: JSON.stringify(
      options.failed == null ? { ok: true, text: `wrote ${path}` } : { ok: false, text: options.failed },
    ),
    existed: options.prior != null,
    priorContent: options.prior ?? null,
  });
}

/** A round of speech: what the model said, what it thought first, which model said it. */
export function speech(
  text: string,
  options: { readonly thought?: string; readonly model?: string; readonly connection?: string } = {},
): CompletionJob {
  const expectation = new CompletionExpectation({ connectionId: options.connection ?? "chatgpt" });
  expectation.model = options.model ?? "gpt-6.1-sol";
  expectation.responseText = text;
  expectation.responseThought = options.thought ?? "";
  return new CompletionJob({ expectation });
}

/** The left lane's title and description: the call the model makes to name its stretch of work. */
export function title(name: string, description = ""): SystemToolJob {
  return new SystemToolJob({
    triggersReactLoop: false,
    tapeHidden: true,
    name: "update_metadata",
    argsJson: JSON.stringify({ current_turn_title: name, current_turn_description: description }),
    completed: true,
  });
}

export const task = (
  verb: "create" | "start" | "drop" | "validate",
  taskId: string,
  extra: Record<string, unknown> = {},
) => tool(`task__${verb}`, { taskId, ...extra }, { result: "ok" });
export const goal = (objective: string) => tool("goal__set", { objective }, { result: "ok" });

/** A scheme batch and the calls it made, sealed. A `live` one is still running. */
export function scheme(
  expr: string,
  calls: readonly ToolCallJob[],
  description = "",
  options: { readonly live?: boolean } = {},
): ProgrammaticJob {
  const live = options.live === true;
  const job = new ProgrammaticJob({
    toolCallId: `scheme-${expr.length}`,
    toolName: "scheme_repl",
    argsJson: JSON.stringify({ expr, ...(description === "" ? {} : { description }) }),
    outcomeJson: live ? null : JSON.stringify({ ok: true, value: ["#t"] }),
    completed: !live,
  });
  for (const call of calls) job.pushInvocation(call);
  return job;
}

/**
 * An agent this session spawned. `worker` is the session the kernel glances.
 * A background call (the default) leaves its result as a notification for
 * {@link settled} to claim; a call that waited closes in its own round.
 */
export function agent(
  spec: string,
  message: string,
  options: {
    readonly worker: string;
    readonly background?: boolean;
    readonly live?: boolean;
    readonly failed?: string;
    readonly cancelled?: boolean;
  },
): AgentCallJob {
  const background = options.background ?? true;
  const job = new AgentCallJob({
    toolCallId: `call-${options.worker}`,
    name: background ? "agent__send" : "agent__ask",
    argsJson: JSON.stringify({ spec, message }),
    workerSessionId: options.worker,
    background,
    voidLegal: background,
    cancelled: options.cancelled === true,
    completed: options.live !== true,
  });
  if (options.live === true) return job;
  if (options.failed != null) job.outcome = new FailureOutcome({ message: options.failed });
  else if (options.cancelled !== true) job.outcome = new SuccessfulOutcome({ valueJson: JSON.stringify("done") });
  if (background) {
    job.notifications.push(new AgentCallNotification({ message: `job ${job.toolCallId} finished`, result: true }));
  }
  return job;
}

/** A round taking in background results: the notifications the daemon claims onto a turn. */
export function settled(...calls: readonly AgentCallJob[]): TurnNotificationChunk {
  return new TurnNotificationChunk({
    notifications: calls.flatMap((call) => call.notifications.filter((n) => n.result)),
  });
}

/* Turns and sessions. */

export type TurnSpec = {
  readonly prompt: string;
  readonly work: readonly TurnChunk[];
  /** The executor is still inside the turn. */
  readonly live?: boolean;
  /** A question the model left for you when the turn ended. */
  readonly question?: string;
};

/** A call the policy sent to the human: it waits on the composer's cover. Build it `live`. */
export function asking<T extends SystemToolJob>(job: T): T {
  if (job.completed) throw new Error("an ask is a call that has not run: build it live");
  job.policyResult = "ask";
  return job;
}

export function turn(spec: TurnSpec, tail: SessionTurn | SessionSystemPrompt = new SessionSystemPrompt()): SessionTurn {
  const made = new SessionTurn({
    turnTail: tail,
    prompt: prompt.user`${spec.prompt}`,
    queue: [],
    doneWork: [...spec.work],
    reducerExited: spec.live !== true,
    permissionMode: "manual",
    questionLine: spec.question ?? "",
  });
  for (const chunk of made.doneWork) made.pushChild(chunk);
  if (spec.live === true && !made.openWork && !made.queuedContinuation) {
    made.queue.push(new TurnPromptChunk());
  }
  return made;
}

export type SessionSpec = {
  readonly id: string;
  readonly project?: string;
  /** A manual rename. Without one the title comes from the tape, as it does live. */
  readonly title?: string;
  readonly turns: readonly TurnSpec[];
  readonly kvs?: Readonly<Record<string, string>>;
};

export function session(spec: SessionSpec): SessionDocument {
  const root = new SessionRoot({ sessionId: spec.id, path: spec.project ?? PROJECT });
  if (spec.title != null) root.manualTitle = spec.title;
  let head: SessionTurn | null = null;
  for (const next of spec.turns) head = turn(next, head ?? new SessionSystemPrompt());
  root.head = head;
  const doc = SessionDocument.bootstrap(root);
  if (spec.kvs != null) {
    doc.root.applyKvs(Object.entries(spec.kvs).map(([key, value]) => ({ form: "kv-set", key, value })));
  }
  return doc;
}

/* The kernel: connections, projects, and the glance rows the sidebar lists. */

export type WireSpec = {
  readonly id: string;
  readonly name: string;
  /** The driver it runs on; defaults to its id. */
  readonly driver?: string;
  /** Its endpoint, as `/connect` reads it to tell which offers are taken. */
  readonly baseUrl?: string;
  readonly models: readonly string[];
  readonly modelNames?: Readonly<Record<string, string>>;
  readonly modelPricing?: Readonly<
    Record<string, { readonly prompt: number; readonly completion: number; readonly cacheRead?: number }>
  >;
  readonly can?: readonly string[];
  readonly failed?: string;
  readonly identity?: Record<string, unknown>;
  readonly keyMask?: string;
  readonly account?: Record<string, unknown>;
};

const HOUR = 3600;

export const WIRES: readonly WireSpec[] = [
  {
    id: "chatgpt",
    name: "ChatGPT",
    models: ["gpt-6.1-sol", "gpt-6-sol", "gpt-6-mini"],
    identity: { displayName: "Ada Lovelace", plan: "pro" },
    account: {
      balanceDetail: {
        windows: [
          { label: "5h", remainingPercent: 62, resetAt: now() + 3 * HOUR },
          { label: "weekly", remainingPercent: 84, resetAt: now() + 5 * 24 * HOUR },
        ],
      },
    },
  },
  {
    id: "grok",
    name: "Grok",
    models: ["grok-4.7", "grok-4.7-build-fast"],
    identity: { displayName: "ada_l" },
    account: { balanceDetail: { windows: [{ label: "weekly", remainingPercent: 10, resetAt: now() + 42 * HOUR }] } },
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    models: [
      "nvidia/nemotron-3.5-super",
      "nvidia/nemotron-3.5-super:free",
      "anthropic/claude-opus-5.5",
      "x-ai/grok-4.7",
      "qwen/qwen4-coder",
    ],
    modelNames: {
      "nvidia/nemotron-3.5-super": "NVIDIA: Nemotron 3.5 Super",
      "nvidia/nemotron-3.5-super:free": "NVIDIA: Nemotron 3.5 Super (free)",
    },
    modelPricing: {
      "nvidia/nemotron-3.5-super": { cacheRead: 0.1, prompt: 1, completion: 10 },
      "nvidia/nemotron-3.5-super:free": { prompt: 0, completion: 0 },
      "anthropic/claude-opus-5.5": { cacheRead: 1.5, prompt: 15, completion: 75 },
      "x-ai/grok-4.7": { cacheRead: 0.2, prompt: 2, completion: 10 },
      "qwen/qwen4-coder": { prompt: 0.15, completion: 0.6 },
    },
    keyMask: "sk-or-...8768",
    account: { balance: { balance: "74.75", currency: { code: "USD", symbol: "$" } } },
  },
  {
    id: "lmstudio",
    name: "LM Studio",
    driver: "openai-compat",
    baseUrl: "http://127.0.0.1:1234/v1",
    models: ["qwen4-coder-32b"],
    failed: "connect ECONNREFUSED 127.0.0.1:1234",
  },
  { id: "web", name: "Web search", models: ["search"], can: ["web-search"] },
];

function now(): number {
  return Math.floor(Date.now() / 1000);
}

/** One kernel glance row: what the daemon projects from a session it runs. */
export type GlanceRow = {
  readonly title?: string;
  readonly model?: string;
  /** What the worker last said it is doing. */
  readonly status?: string;
  readonly askLine?: string;
  readonly specName?: string;
  readonly oneShot?: boolean;
  readonly lastPrompt?: string;
  readonly at?: number;
  readonly openTurn?: boolean;
  readonly asking?: boolean;
  readonly unfinished?: SessionUnfinished;
};

/** A local server the daemon found answering on a known port. */
export type LocalServer = { readonly name: string; readonly port: number; readonly path?: string };

export type KernelSpec = {
  /** Local servers the openai-compat driver offers as live. */
  readonly local?: readonly LocalServer[];
  readonly projects?: readonly string[];
  readonly sessions?: Readonly<Record<string, GlanceRow>>;
  readonly bots?: Readonly<Record<string, string>>;
  readonly wires?: readonly WireSpec[];
};

const REMOTE_OFFERS: readonly (readonly [string, string])[] = [
  ["OpenAI", "https://api.openai.com/v1"],
  ["Groq", "https://api.groq.com/openai/v1"],
  ["DeepSeek", "https://api.deepseek.com/v1"],
  ["Mistral", "https://api.mistral.ai/v1"],
  ["Together", "https://api.together.ai/v1"],
  ["xAI", "https://api.x.ai/v1"],
  ["Google AI Studio", "https://generativelanguage.googleapis.com/v1beta/openai"],
  ["Fireworks", "https://api.fireworks.ai/inference/v1"],
  ["Cerebras", "https://api.cerebras.ai/v1"],
  ["Perplexity", "https://api.perplexity.ai"],
];

function offer(name: string, description: string, baseUrl: string | null, live: boolean) {
  return { name, description, live, adoptable: true, settings: baseUrl == null ? {} : { baseUrl } };
}

/** The completion drivers a daemon registers, with the offers each advertises. */
function driverCatalog(local: readonly LocalServer[]): DriverSpec[] {
  const driver = (
    name: string,
    description: string,
    multiplicity: "add-by-default" | "add-as-secondary",
    offers: readonly object[],
  ): DriverSpec => {
    const made = new DriverSpec({ name, description, abilityClaim: ["completion"], multiplicity });
    made.offers = offers;
    return made;
  };
  return [
    driver("chatgpt", "ChatGPT subscription", "add-by-default", [
      offer("ChatGPT", "ChatGPT subscription", "https://chatgpt.com/backend-api/codex", true),
    ]),
    driver("grok", "Grok subscription", "add-by-default", [
      offer("Grok", "Grok subscription", "https://cli-chat-proxy.grok.com/v1", true),
    ]),
    driver("openrouter", "OpenRouter", "add-by-default", [
      offer("OpenRouter", "OpenRouter API", "https://openrouter.ai/api/v1", true),
    ]),
    driver("nous", "Nous Portal", "add-by-default", [
      offer("Nous Portal", "Nous Research inference API", "https://inference-api.nousresearch.com/v1", true),
    ]),
    driver("openai-compat", "OpenAI-compatible", "add-as-secondary", [
      ...local.map((server) =>
        offer(
          server.name,
          `Local OpenAI-compat :${server.port}`,
          `http://127.0.0.1:${server.port}${server.path ?? "/v1"}`,
          true,
        ),
      ),
      offer("OpenAI-compatible", "Any OpenAI-compatible endpoint", null, false),
      ...REMOTE_OFFERS.map(([name, url]) => offer(name, name, url, false)),
    ]),
  ];
}

function addWire(root: KernelRoot, wire: WireSpec): void {
  const name = wire.driver ?? wire.id;
  const driver = root.drivers[name] ?? new DriverSpec({ name, abilityClaim: [...(wire.can ?? ["completion"])] });
  root.drivers[name] = driver;
  const connection = new ConnectionSpec({ driver, name: wire.name });
  if (wire.baseUrl != null) connection.configuration = { baseUrl: wire.baseUrl };
  root.connections[wire.id] = connection;
}

function stampWire(doc: KernelDocument, wire: WireSpec): void {
  doc.root.connections[wire.id].stampProcess({
    readyState: wire.failed == null ? "ready" : "failed",
    error: wire.failed ?? "",
    live: {
      models: [...wire.models],
      ...(wire.modelNames == null ? {} : { modelNames: wire.modelNames }),
      ...(wire.modelPricing == null ? {} : { modelPricing: wire.modelPricing }),
      ...(wire.identity == null ? {} : { identity: wire.identity }),
      ...(wire.keyMask == null ? {} : { keyMask: wire.keyMask }),
      ...(wire.account == null ? {} : { account: wire.account }),
    },
  });
}

export function kernel(spec: KernelSpec = {}): KernelDocument {
  const root = new KernelRoot();
  root.approvalAskThrottleMs = 1000;
  for (const path of spec.projects ?? [PROJECT]) root.projects[path] = "";
  for (const [id, row] of Object.entries(spec.sessions ?? {})) {
    root.sessions[id] = new SessionOverview({
      title: row.title ?? "",
      lastPrompt: row.lastPrompt ?? "",
      lastMessageAt: row.at ?? Date.now(),
      openTurn: row.openTurn ?? false,
      asking: row.asking ?? false,
      unfinished: row.unfinished ?? "",
      model: row.model ?? "",
      status: row.status ?? "",
      askLine: row.askLine ?? "",
      specName: row.specName ?? "",
      oneShot: row.oneShot ?? false,
    });
  }
  for (const [name, sessionId] of Object.entries(spec.bots ?? {})) root.botsRoster[name] = sessionId;
  for (const driver of driverCatalog(spec.local ?? [])) root.drivers[driver.name] = driver;
  for (const wire of spec.wires ?? WIRES) addWire(root, wire);
  const doc = KernelDocument.bootstrap(root);
  for (const wire of spec.wires ?? WIRES) stampWire(doc, wire);
  return doc;
}

export function project(
  path: string,
  sessions: readonly string[],
  bots: Readonly<Record<string, string>> = {},
): ProjectDocument {
  const doc = ProjectDocument.create(path);
  for (const id of sessions) doc.root.sessions[id] = "";
  for (const [name, id] of Object.entries(bots)) doc.root.botsRoster[name] = id;
  return doc;
}

/**
 * A world around some sessions: each session's project holds it, and the
 * kernel lists it the way the daemon's glance would (its title, its prompt).
 */
export function worldOf(
  sessions: readonly SessionDocument[],
  options: {
    readonly kernel?: Omit<KernelSpec, "sessions">;
    readonly extraSessions?: KernelSpec["sessions"];
    /** Worker sessions: the kernel glances them, no project lists them. */
    readonly workers?: KernelSpec["sessions"];
    /** Worker documents a peek opens. */
    readonly peeks?: () => readonly SessionDocument[];
    /** Program runs the daemon would stream, by the program's `toolCallId`. */
    readonly workflows?: Readonly<Record<string, WorkflowRun>>;
    readonly refuse?: boolean;
    readonly link?: Link;
    readonly connect?: ConnectScripts;
    readonly portless?: boolean;
  } = {},
): StoryDial {
  const byProject = new Map<string, string[]>();
  for (const doc of sessions) {
    const ids = byProject.get(doc.root.path) ?? [];
    ids.push(doc.root.sessionId);
    byProject.set(doc.root.path, ids);
  }
  const extra = options.extraSessions ?? {};
  const listed = [...byProject.keys(), ...(options.kernel?.projects ?? [])];
  const paths = [...new Set(listed.length === 0 ? [PROJECT] : listed)];
  const rows: Record<string, GlanceRow> = { ...options.workers, ...extra };
  for (const [index, doc] of sessions.entries()) {
    const head = doc.root.head;
    // The fields the daemon's glance reads off the same root.
    rows[doc.root.sessionId] = {
      title: doc.root.title,
      lastPrompt: head == null ? "" : String(head.prompt),
      at: Date.now() - index * 60_000,
      openTurn: doc.root.openTurn,
      asking: doc.root.asking,
      unfinished: doc.root.unfinished,
    };
  }
  return new StoryDial({
    kernel: kernel({ ...options.kernel, projects: paths, sessions: rows }),
    projects: paths.map((path) =>
      project(path, [...(byProject.get(path) ?? []), ...(path === PROJECT ? Object.keys(extra) : [])]),
    ),
    sessions,
    refuse: options.refuse === true,
    ...(options.link == null ? {} : { link: options.link }),
    ...(options.connect == null ? {} : { connect: options.connect }),
    portless: options.portless === true,
    ...(options.peeks == null ? {} : { peeks: options.peeks() }),
    ...(options.workflows == null ? {} : { workflows: options.workflows }),
  });
}

/* The dial: the same surface the frame reads, over frozen documents. */

export type WorldSpec = {
  readonly kernel: KernelDocument | null;
  readonly projects?: readonly ProjectDocument[];
  readonly sessions?: readonly SessionDocument[];
  /** What the dial says about its line to the daemon. */
  readonly link?: Link;
  /** Hold every route in attaching: the frame's pending face. */
  readonly attaching?: boolean;
  /** The session/kernel write actions throw a refusal error. */
  readonly refuse?: boolean;
  /** How `control.connections.create` / `flow.submit` goes, per provider. */
  readonly connect?: ConnectScripts;
  /** Simulate server contour (disables `local.*` plane). */
  readonly contour?: DialContour;
  /** Simulate local contour unavailable or offline linkless state in stories. */
  readonly portless?: boolean;
  /** Sessions only a peek opens: workers no project lists. */
  readonly peeks?: readonly SessionDocument[];
  /** Program runs the daemon would stream, by the program's `toolCallId`. */
  readonly workflows?: Readonly<Record<string, WorkflowRun>>;
};

export type RpcCall = { readonly method: string; readonly params: unknown };

/** Unknown / unmodeled step used to test terminal fallback (`Finish this in the terminal`). */
export type UnknownFlowStep = { readonly rawStep: Readonly<Record<string, unknown>> };

/**
 * What the daemon answers at one point of a connect flow: a typed FlowStep
 * (or raw unrecognized step), the connection it made, a cancellation,
 * an RPC error, silence until cancelled, or any of those after a delay (`next`).
 */
export type ConnectReply =
  | FlowStep
  | UnknownFlowStep
  | { readonly done: string; readonly wire?: WireSpec }
  | { readonly refused: true }
  | { readonly fail: string }
  | { readonly hang: true }
  | { readonly after: number; readonly next: ConnectReply };

/** Replies in order: the first answers `create`/`startAuth`, each next one `flow.submit`. Keyed by driver or `driver:name`. */
export type ConnectScripts = Readonly<Partial<Record<string, readonly ConnectReply[]>>>;

/**
 * Serves a world to the frame. `follow` commits a route's documents at once.
 * The v2 HTTP client handlers apply writes directly to the same reactive models
 * and Electric LiveShapes so stories stay interactive without a socket.
 */
function rewindStory(root: SessionRoot, turnId: string): { readonly turnId: string } {
  const ceiling = resolvedTip(root.head, root.tip);
  if (ceiling == null) throw new Error("Nothing to rewind.");
  let loaded: SessionTurn | null = null;
  let unit: SessionTurn | null = ceiling;
  const seen = new Set<SessionTurn>();
  while (unit != null && !seen.has(unit)) {
    seen.add(unit);
    if (unit.uuid === turnId) loaded = unit;
    const tail: unknown = unit.turnTail;
    unit = tail instanceof SessionTurn ? tail : null;
  }
  if (loaded == null) throw new Error(`Unknown turn ${turnId}.`);
  root.rewindHead(loaded, ceiling);
  return { turnId: loaded.uuid };
}

function storySkillSource(name: string, description: string, body = ""): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
}

type PlaneMethods<T> = {
  readonly [K in keyof T]: T[K] extends (...args: never[]) => unknown
    ? (input: Parameters<T[K]>[0]) => ReturnType<T[K]>
    : PlaneMethods<T[K]>;
};

function serializeStoryBot(name: string, bot: BotSpec) {
  return {
    name: bot.name || name,
    description: bot.description ?? "",
    recipeScope: bot.recipeScope ?? "session",
    keepAlive: bot.keepAlive === true,
    instructions: typeof bot.instructions === "string" ? bot.instructions : String(bot.instructions ?? ""),
    tools: [...(bot.tools ?? [])],
    invokes: [...(bot.invokes ?? [])],
    reasoningEffort: bot.reasoningEffort ?? null,
    skills: [...(bot.skills ?? [])],
    modelPreferences: [...(bot.modelPreferences ?? [])],
    behaviorJson: bot.behaviorJson ?? null,
    mcpJson: bot.mcpJson ?? "",
    error: bot.error ?? null,
  };
}

function serializeStoryDrivers(drivers: KernelRoot["drivers"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, driver] of Object.entries(drivers ?? {})) {
    if (driver == null) continue;
    out[key] = {
      name: driver.name || key,
      description: driver.description ?? "",
      importPath: driver.importPath ?? "",
      abilityClaim: [...(driver.abilityClaim ?? [])],
      multiplicity: driver.multiplicity === "add-by-default" ? "add-by-default" : "add-as-secondary",
      readyState: driver.readyState ?? null,
      error: driver.error ?? "",
      offers: Array.isArray(driver.offers) ? driver.offers.map((item) => ({ ...item })) : [],
      live: driver.live != null && typeof driver.live === "object" ? { ...driver.live } : {},
    };
  }
  return out;
}

function serializeStoryConnections(connections: KernelRoot["connections"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(connections ?? {})) {
    if (spec == null) continue;
    out[key] = {
      id: spec.id || key,
      driverName: spec.driver?.name ?? "",
      name: spec.name ?? "",
      annotation: spec.annotation ?? "",
      readyState: spec.readyState ?? null,
      error: spec.error ?? "",
      configuration:
        spec.configuration != null && typeof spec.configuration === "object" ? { ...spec.configuration } : {},
      live: spec.live != null && typeof spec.live === "object" ? { ...spec.live } : {},
    };
  }
  return out;
}

function serializeStoryPlugins(plugins: KernelRoot["plugins"]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, plugin] of Object.entries(plugins ?? {})) {
    if (plugin == null) continue;
    const rec = plugin as unknown as Record<string, unknown>;
    out[key] = {
      pluginName: typeof rec.pluginName === "string" ? rec.pluginName : key,
      description: typeof rec.description === "string" ? rec.description : "",
      sourceNpm: typeof rec.sourceNpm === "string" ? rec.sourceNpm : "",
      sourceVersion: typeof rec.sourceVersion === "string" ? rec.sourceVersion : "",
      rootPath: typeof rec.rootPath === "string" ? rec.rootPath : "",
      enabled: rec.enabled !== false,
      foreground: rec.foreground !== false,
      hasForegroundBot: rec.hasForegroundBot === true,
      modules: Array.isArray(rec.modules) ? [...rec.modules] : [],
      installedAt: typeof rec.installedAt === "number" ? rec.installedAt : 0,
      problem: typeof rec.problem === "string" ? rec.problem : null,
    };
  }
  return out;
}

function serializeStoryCommands(commands: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, cmd] of Object.entries(commands ?? {})) {
    if (cmd == null || typeof cmd !== "object") continue;
    const rec = cmd as Record<string, unknown>;
    out[key] = {
      verb: typeof rec.verb === "string" ? rec.verb : key,
      description: typeof rec.description === "string" ? rec.description : "",
      aliases: Array.isArray(rec.aliases) ? [...rec.aliases] : [],
      source: typeof rec.source === "string" ? rec.source : "",
      body: typeof rec.body === "string" ? rec.body : "",
    };
  }
  return out;
}

function serializeStoryKernelProjection(root: KernelRoot, projects: ReadonlyMap<string, ProjectDocument>): string {
  const projectBots: Record<string, Record<string, unknown>> = {};
  const projectCommands: Record<string, Record<string, unknown>> = {};
  for (const [path, doc] of projects) {
    const bots: Record<string, unknown> = {};
    for (const [name, bot] of Object.entries(doc.root.bots ?? {})) {
      if (bot != null) bots[name] = serializeStoryBot(name, bot);
    }
    projectBots[path] = bots;
    projectCommands[path] = serializeStoryCommands(
      (doc.root as unknown as { commands?: Record<string, unknown> }).commands,
    );
  }
  const bots: Record<string, unknown> = {};
  for (const [name, bot] of Object.entries(root.bots ?? {})) {
    if (bot != null) bots[name] = serializeStoryBot(name, bot);
  }
  const pluginTools: Record<string, unknown> = {};
  const rawTools = (root as unknown as { pluginTools?: Record<string, unknown> }).pluginTools;
  if (rawTools != null && typeof rawTools === "object") {
    for (const [name, spec] of Object.entries(rawTools)) {
      if (spec == null || typeof spec !== "object") continue;
      const rec = spec as Record<string, unknown>;
      pluginTools[name] = {
        name,
        question: typeof rec.question === "string" ? rec.question : null,
        effect: typeof rec.effect === "string" ? rec.effect : null,
        caption: typeof rec.caption === "string" ? rec.caption : null,
      };
    }
  }
  const triggers = root.compactTriggers as { soft?: string; hard?: string } | undefined;
  return JSON.stringify({
    authorizationJson: root.authorizationJson ?? "",
    compactStrategy: root.compactStrategy ?? "@inhuman.tools/harness/compact.scm",
    compactTriggers: { soft: triggers?.soft ?? "75%", hard: triggers?.hard ?? "95%" },
    compactKeepTurns: root.compactKeepTurns ?? 1,
    autoModeClassifier: root.autoModeClassifier ?? "@inhuman.tools/policy-processor/auto-mode-ask.scm",
    contextGlowRemaining: root.contextGlowRemaining ?? "75%",
    approvalAskThrottleMs: root.approvalAskThrottleMs ?? 0,
    speculativePolicyProcessingTools: root.speculativePolicyProcessingTools ?? 2,
    shellTailBytes: root.shellTailBytes ?? 16384,
    statusline: root.statusline ?? "",
    statuslineRefresh: root.statuslineRefresh ?? "round",
    superKey: root.superKey === "cmd" ? "cmd" : "ctrl",
    hideFloorTools: root.hideFloorTools === true,
    reActLoopIntentDetectedEnabled: root.reActLoopIntentDetectedTrigger?.enabled !== false,
    retryMaxAttempts: root.retryMaxAttempts ?? 15,
    retryBackgroundMaxAttempts: root.retryBackgroundMaxAttempts ?? 0,
    modelsUsage: { ...(root.modelsUsage ?? {}) },
    lastUsedConnectionModel: { ...(root.lastUsedConnectionModel ?? {}) },
    botsRoster: { ...(root.botsRoster ?? {}) },
    drivers: serializeStoryDrivers(root.drivers),
    connections: serializeStoryConnections(root.connections),
    plugins: serializeStoryPlugins(root.plugins),
    pluginTools,
    commands: serializeStoryCommands((root as unknown as { commands?: Record<string, unknown> }).commands),
    bots,
    agentCalls: {},
    projectBots,
    projectCommands,
  });
}

function projectDocToRow(doc: ProjectDocument): ProjectRow {
  return {
    projectId: doc.root.projectId || doc.root.path,
    kernelId: "local",
    title: doc.root.title,
    kind: doc.root.kind,
    workspacePath: doc.root.path,
    defaultPermissionMode: doc.root.defaultPermissionMode || "manual",
    authorizationJson: doc.root.authorizationJson || "",
    repoAuthorizationJson: "",
    policyWarningsJson: "[]",
    kvsJson: JSON.stringify(doc.root.kvs ?? {}),
    lastUsedModelJson: JSON.stringify(doc.root.lastUsedConnectionModel ?? {}),
    enabledPluginsJson: JSON.stringify(doc.root.enabledPlugins ?? []),
    pluginConfigsJson: JSON.stringify(doc.root.pluginConfigs ?? {}),
    botsRosterJson: JSON.stringify(doc.root.botsRoster ?? {}),
    trusted: doc.root.trusted,
    contentHash: doc.root.contentHash || null,
    revision: 1,
    updatedAtMs: Date.now(),
  };
}

export class StoryDial {
  kernel: KernelDocument | null;
  readonly projects = new Map<string, ProjectDocument>();
  project: ProjectDocument | null = null;
  session: SessionDocument | null = null;
  target: RouteTarget = { kind: "kernel" };
  requestedTarget: RouteTarget = { kind: "kernel" };
  link: Link | null;
  attaching: boolean;
  readonly contour: DialContour;
  readonly isRemote = false;

  readonly kernelMeta = new LiveShape<string, KernelRow>((row) => row.id);
  readonly projectRows = new LiveShape<string, ProjectRow, ProjectRow, ProjectIndexName>((row) => row.projectId, {
    indexes: {
      workspacePath: (row) => row.workspacePath,
      kind: (row) => row.kind,
    },
  });
  readonly connectionRows = new LiveShape<string, ConnectionRow>((row) => row.id);
  readonly activeSessions = new LiveShape<string, SessionSummaryRow, SessionSummaryRow, ActiveSessionIndexName>(
    (row) => row.sessionId,
    {
      indexes: {
        projectId: (row) => row.projectId,
        workspacePath: (row) => row.workspacePath,
        parentSessionId: (row) => row.parentSessionId,
      },
    },
  );
  readonly recentSessions = new LiveShape<string, SessionSummaryRow, SessionSummaryRow, RecentSessionIndexName>(
    (row) => row.sessionId,
    {
      indexes: {
        projectId: (row) => row.projectId,
        workspacePath: (row) => row.workspacePath,
      },
    },
  );
  readonly pendingApprovals = new LiveShape<string, PendingApprovalRow, PendingApprovalRow, PendingApprovalIndexName>(
    (row) => row.approvalId,
    {
      indexes: {
        sessionId: (row) => row.sessionId,
      },
    },
  );
  readonly grants = new LiveShape<string, StoredGrantRow, StoredGrantRow, GrantIndexName>((row) => row.id, {
    indexes: {
      scope: (row) => row.scope,
      sessionId: (row) => row.sessionId,
      kind: (row) => row.kind,
    },
  });
  readonly scmResources = new LiveShape<string, ScmResourceRow, ScmResourceRow, ScmResourceIndexName>((row) => row.id, {
    indexes: {
      kind: (row) => row.kind,
      scope: (row) => row.scope,
      scopeId: (row) => row.scopeId,
    },
  });
  readonly childSessions = new Map<string, LiveShape<string, SessionSummaryRow>>();
  readonly kernelView: KernelProjectionView;
  readonly #stopProjectionSync: () => void;

  readonly calls: RpcCall[] = [];
  readonly #sessions = new Map<string, SessionDocument>();
  readonly #peeks = new Map<string, SessionDocument>();
  readonly #holdAttaching: boolean;
  readonly #refuse: boolean;
  readonly #scripts: ConnectScripts;
  readonly #workflows: Readonly<Record<string, WorkflowRun>>;
  /** Active v2 flows keyed by `flowId`. */
  readonly #flows = new Map<
    string,
    {
      readonly kind: "create" | "auth";
      readonly sessionId: string | null;
      readonly script: readonly ConnectReply[];
      at: number;
      release?: () => void;
    }
  >();

  constructor(world: WorldSpec) {
    this.kernel = world.kernel;
    this.contour = world.contour ?? "local";
    this.kernelView = new KernelProjectionView({
      kernelMeta: this.kernelMeta.asReadonly(),
      projects: this.projectRows.asReadonly(),
      connections: this.connectionRows.asReadonly(),
      activeSessions: this.activeSessions.asReadonly(),
      recentSessions: this.recentSessions.asReadonly(),
      pendingApprovals: this.pendingApprovals.asReadonly(),
      grants: this.grants.asReadonly(),
      scmResources: this.scmResources.asReadonly(),
    });
    for (const doc of world.projects ?? []) {
      this.projects.set(doc.root.path, doc);
    }
    for (const doc of world.sessions ?? []) this.#sessions.set(doc.root.sessionId, doc);
    for (const doc of world.peeks ?? []) this.#peeks.set(doc.root.sessionId, doc);
    this.#stopProjectionSync = autorun(() => {
      const k = this.kernel;
      const projRows = [...this.projects.values()].map((doc) => projectDocToRow(doc));
      const existingPaths = new Set(projRows.map((row) => row.workspacePath ?? row.projectId));
      if (k != null) {
        for (const path of Object.keys(k.root.projects ?? {})) {
          if (existingPaths.has(path)) continue;
          existingPaths.add(path);
          projRows.push({
            projectId: path,
            kernelId: "local",
            title: "",
            kind: "local",
            workspacePath: path,
            defaultPermissionMode: "",
            authorizationJson: "",
            repoAuthorizationJson: "",
            policyWarningsJson: "[]",
            kvsJson: "{}",
            lastUsedModelJson: "{}",
            enabledPluginsJson: "[]",
            pluginConfigsJson: "{}",
            botsRosterJson: "{}",
            trusted: false,
            contentHash: null,
            revision: 1,
            updatedAtMs: 0,
          });
        }
        const projectionJson = serializeStoryKernelProjection(k.root, this.projects);
        const kvsJson = JSON.stringify(k.root.kvs ?? {});
        const sessionRows: SessionSummaryRow[] = [];
        const seenSessions = new Set<string>();
        const pathBySession = new Map<string, string>();
        for (const [path, doc] of this.projects) {
          for (const sid of Object.keys(doc.root.sessions ?? {})) pathBySession.set(sid, path);
        }
        for (const doc of this.#sessions.values()) {
          if (doc.root.path !== "") pathBySession.set(doc.root.sessionId, doc.root.path);
        }
        for (const [sessionId, overview] of Object.entries(k.root.sessions ?? {})) {
          if (overview == null || seenSessions.has(sessionId)) continue;
          seenSessions.add(sessionId);
          const workspacePath = pathBySession.get(sessionId) ?? "";
          sessionRows.push({
            sessionId,
            kernelId: "local",
            projectId: workspacePath,
            title: overview.title || overview.lastPrompt || "",
            workspacePath,
            mode: "assistant",
            permissionMode: "manual",
            running: overview.openTurn === true,
            headTurnId: overview.title || overview.lastPrompt || overview.status ? "t-story" : null,
            parentSessionId: null,
            parentCallId: null,
            depth: 0,
            revision: 1,
            createdAtMs: overview.lastMessageAt ?? 0,
            lastActiveAtMs: overview.lastMessageAt ?? 0,
            archivedAtMs: null,
            pendingApprovalCount: 0,
            isActive: overview.openTurn === true,
          });
        }
        this.kernelMeta.applyDelta({
          kind: "shape/delta",
          subscriptionId: this.kernelMeta.subscriptionId,
          offset: 1,
          reset: true,
          upserts: [
            {
              id: "local",
              kernelId: "local",
              defaultModel: k.root.kvs?.model ?? "",
              permissionMode: k.root.defaultPermissionMode ?? "manual",
              enabledPluginsJson: JSON.stringify(
                Object.entries(k.root.plugins ?? {})
                  .filter(([, plugin]) => (plugin as { enabled?: boolean } | undefined)?.enabled !== false)
                  .map(([name]) => name),
              ),
              kvsJson,
              remoteStatusJson: "",
              policyWarningsJson: "[]",
              projectionJson,
              updatedAtMs: 0,
            },
          ],
          deletes: [],
        });
        this.recentSessions.applyDelta({
          kind: "shape/delta",
          subscriptionId: this.recentSessions.subscriptionId,
          offset: 1,
          reset: true,
          upserts: sessionRows,
          deletes: [],
        });
        const pendingRows: PendingApprovalRow[] = [];
        for (const [sessionId, overview] of Object.entries(k.root.sessions ?? {})) {
          if (overview?.asking === true || overview?.unfinished === "ask") {
            pendingRows.push({
              approvalId: `story-ask:${sessionId}`,
              kernelId: "local",
              sessionId,
              turnId: "t-story",
              kind: "ask",
              tool: "shell",
              object: "shell",
              summary: overview.askLine || "awaiting approval",
              detail: "",
              verdictJson: "{}",
              flagsJson: "[]",
              grantOptionsJson: "[]",
              ackOptionsJson: "[]",
              widenPath: null,
              escalatedFromSessionId: null,
              createdAtMs: overview.lastMessageAt ?? 0,
            });
          }
        }
        this.pendingApprovals.applyDelta({
          kind: "shape/delta",
          subscriptionId: this.pendingApprovals.subscriptionId,
          offset: 1,
          reset: true,
          upserts: pendingRows,
          deletes: [],
        });
      }
      this.projectRows.applyDelta({
        kind: "shape/delta",
        subscriptionId: this.projectRows.subscriptionId,
        offset: 1,
        reset: true,
        upserts: projRows,
        deletes: [],
      });
    });
    this.scmResources.applyDelta({
      kind: "shape/delta",
      subscriptionId: this.scmResources.subscriptionId,
      offset: 1,
      reset: true,
      upserts: [
        {
          id: "skill:project:review",
          kernelId: "local",
          scope: "project",
          scopeId: PROJECT,
          kind: "skill",
          name: "review",
          source: storySkillSource("review", "Look at the diff again"),
          sha256: "story-review",
          updatedAtMs: 1,
        },
        {
          id: "skill:kernel:ponytail",
          kernelId: "local",
          scope: "kernel",
          scopeId: "local",
          kind: "skill",
          name: "ponytail",
          source: storySkillSource("ponytail", "The shortest change that works"),
          sha256: "story-ponytail",
          updatedAtMs: 1,
        },
      ],
      deletes: [],
    });
    this.link = world.link ?? (world.portless ? { kind: "unanswered" } : null);
    this.#holdAttaching = world.attaching === true;
    this.#refuse = world.refuse === true;
    this.#scripts = world.connect ?? {};
    this.#workflows = world.workflows ?? {};
    this.attaching = this.#holdAttaching;
    makeObservable(this, {
      kernel: observable.ref,
      kernelConnected: computed,
      projectView: computed,
      projects: observable,
      project: observable.ref,
      session: observable.ref,
      target: observable.ref,
      requestedTarget: observable.ref,
      link: observable.ref,
      attaching: observable,
    });
  }

  get kernelConnected(): boolean {
    return this.kernel != null;
  }

  get projectView(): ProjectProjectionView | null {
    const target = this.target;
    if (target.kind === "project" || target.kind === "project-session") {
      return this.kernelView.projectFor(target.path);
    }
    const path = this.project?.root.path ?? this.session?.root.path ?? "";
    return path === "" ? null : this.kernelView.projectFor(path);
  }

  projectViewFor(pathOrId: string): ProjectProjectionView | null {
    return this.kernelView.projectFor(pathOrId);
  }

  dispose(): void {
    this.#stopProjectionSync();
  }

  get attachedSessionId(): string | null {
    if (this.attaching || this.link != null || this.session == null) return null;
    return this.session.root.sessionId || this.session.root.uuid || null;
  }

  readonly #runtimeImpl: PlaneMethods<HarnessClient["runtime"]> = {
    commands: {
      describe: async () => ({ catalog: [] }),
      execute: async () => ({ status: "done" as const }),
    },
    sessions: {
      create: async (input) => {
        this.#record("runtime.sessions.create", input);
        const sessionId = input.sessionId ?? `story-session-${this.#sessions.size + 1}`;
        const path = input.scope.kind === "project" ? input.scope.projectId : "";
        const doc = SessionDocument.create(sessionId, path);
        runInAction(() => {
          if (input.title !== undefined) doc.root.manualTitle = input.title;
          if (input.settings !== undefined) this.#applySessionSettings(doc.root, input.settings);
          this.#sessions.set(sessionId, doc);
          if (this.kernel != null) {
            this.kernel.root.sessions[sessionId] = new SessionOverview({
              title: doc.root.title,
              lastPrompt: "",
              lastMessageAt: Date.now(),
            });
          }
          if (path !== "") {
            const proj = this.projects.get(path);
            if (proj != null) proj.root.sessions[sessionId] = "";
          }
        });
        return { sessionId };
      },
      rename: async (input) => {
        this.#record("runtime.sessions.rename", input);
        const doc = this.#requireSession(input.sessionId);
        runInAction(() => {
          doc.root.manualTitle = input.title;
        });
        return { title: input.title };
      },
      patchSettings: async (input) => {
        this.#record("runtime.sessions.patchSettings", input);
        const doc = this.#requireSession(input.sessionId);
        runInAction(() => {
          this.#applySessionSettings(doc.root, input);
        });
        return { ok: true as const };
      },
      compact: async (input) => {
        this.#record("runtime.sessions.compact", input);
        return { accepted: true };
      },
    },
    turns: {
      start: async (input) => {
        this.#record("runtime.turns.start", input);
        const doc = this.#requireSession(input.sessionId);
        const turnId = `turn-${Date.now()}`;
        runInAction(() => {
          doc.root.head = turn(
            { prompt: input.prompt, work: [], live: true },
            doc.root.head ?? new SessionSystemPrompt(),
          );
        });
        return { turnId };
      },
      steer: async (input) => {
        this.#record("runtime.turns.steer", input);
        return { ok: true as const };
      },
      continue: async (input) => {
        this.#record("runtime.turns.continue", input);
        return { ok: true as const };
      },
      cancel: async (input) => {
        this.#record("runtime.turns.cancel", input);
        const doc = this.#requireSession(input.sessionId);
        runInAction(() => {
          if (doc.root.head != null) doc.root.head.reducerExited = true;
        });
        return { ok: true as const };
      },
      rewind: async (input) => {
        this.#record("runtime.turns.rewind", input);
        const doc = this.#requireSession(input.sessionId);
        return runInAction(() => rewindStory(doc.root, input.turnId));
      },
      retry: async (input) => {
        this.#record("runtime.turns.retry", input);
        return { turnId: input.turnId };
      },
    },
    queue: {
      enqueue: async (input) => {
        this.#record("runtime.queue.enqueue", input);
        return { itemId: `q-${Date.now()}` };
      },
      steer: async (input) => {
        this.#record("runtime.queue.steer", input);
        return { promoted: true };
      },
      remove: async (input) => {
        this.#record("runtime.queue.remove", input);
        return { removed: true };
      },
    },
    approvals: {
      decide: async (input) => {
        this.#record("runtime.approvals.decide", input);
        this.pendingApprovals.applyDelta({
          kind: "shape/delta",
          subscriptionId: this.pendingApprovals.subscriptionId,
          offset: 1,
          reset: false,
          upserts: [],
          deletes: [input.approvalId],
        });
        return { settled: true };
      },
    },
    policy: {
      setMode: async (input) => {
        this.#record("runtime.policy.setMode", input);
        const doc = this.#requireSession(input.sessionId);
        runInAction(() => {
          doc.root.permissionMode = input.mode;
          if (this.kernel != null) this.kernel.root.defaultPermissionMode = input.mode;
        });
        return { mode: input.mode };
      },
      setClassMode: async (input) => {
        this.#record("runtime.policy.setClassMode", input);
        const doc = this.#requireSession(input.sessionId);
        runInAction(() => {
          const next = withClassMode(layerConfig(doc.root.authorizationOverlayJson), input.classId, input.mode);
          doc.root.authorizationOverlayJson = Object.keys(next).length === 0 ? "" : JSON.stringify(next);
        });
        return { effectiveMode: input.mode };
      },
      explain: async (input) => {
        this.#record("runtime.policy.explain", input);
        return {
          tier: "allow",
          classes: [],
          votes: [],
          resolver: null,
          grant: null,
          grantable: [],
          outcome: "runs",
          ack: null,
          reason: "",
        };
      },
    },
    plugins: {
      invoke: async (input) => {
        this.#record("runtime.plugins.invoke", input);
        return { ok: true as const, value: null };
      },
    },
    attachments: {
      upload: async (input) => {
        this.#record("runtime.attachments.upload", { sessionId: input.sessionId, name: input.file.name });
        return {
          id: `story-att-${Date.now()}`,
          name: input.file.name || "attachment.bin",
          mime: input.file.type || "application/octet-stream",
          size: input.file.size,
          kind: "binary",
        };
      },
    },
  };

  get runtime(): HarnessClient["runtime"] {
    return this.#runtimeImpl as unknown as HarnessClient["runtime"];
  }

  readonly #controlImpl: PlaneMethods<HarnessClient["control"]> = {
    kernel: {
      patchConfig: async (input) => {
        this.#record("control.kernel.patchConfig", input);
        const root = this.kernel?.root;
        if (root != null) {
          runInAction(() => {
            applyStoryConfig(root, input as Record<string, unknown>);
          });
        }
        return { ok: true as const };
      },
    },
    projects: {
      create: async (input) => {
        this.#record("control.projects.create", input);
        const path = (input.workspacePath ?? input.projectId ?? OTHER_PROJECT).trim();
        runInAction(() => {
          if (this.kernel != null) this.kernel.root.projects[path] = "";
          if (!this.projects.has(path)) this.projects.set(path, project(path, []));
        });
        return { projectId: path };
      },
      patch: async (input) => {
        this.#record("control.projects.patch", input);
        const proj =
          this.projects.get(input.projectId) ??
          (this.project?.root.projectId === input.projectId || this.project?.root.path === input.projectId
            ? this.project
            : null);
        if (proj != null) {
          runInAction(() => {
            if (input.defaultPermissionMode !== undefined) {
              proj.root.defaultPermissionMode = input.defaultPermissionMode ?? "";
            }
            const pushKv = (key: string, val: string | null | undefined) => {
              if (val === undefined) return;
              proj.root.applyKvs([val === null ? { form: "kv-clear", key } : { form: "kv-set", key, value: val }]);
            };
            pushKv("model", input.defaultModel);
            pushKv("connection", input.defaultConnectionId);
            pushKv("reasoningEffort", input.defaultReasoningEffort);
            pushKv("context", input.defaultContext);
          });
        }
        return { ok: true as const };
      },
      delete: async (input) => {
        this.#record("control.projects.delete", input);
        return { deleted: true };
      },
      setClassMode: async (input) => {
        this.#record("control.projects.setClassMode", input);
        const proj =
          this.projects.get(input.projectId) ??
          (this.project?.root.projectId === input.projectId || this.project?.root.path === input.projectId
            ? this.project
            : null);
        if (proj != null) {
          runInAction(() => {
            const next = withClassMode(layerConfig(proj.root.authorizationJson), input.classId, input.mode);
            proj.root.authorizationJson = Object.keys(next).length === 0 ? "" : JSON.stringify(next);
          });
        }
        return { effectiveMode: input.mode };
      },
      skills: {
        upsert: async (input) => {
          this.#record("control.projects.skills.upsert", input);
          const id = `skill:project:${input.projectId}:${input.name}`;
          this.scmResources.applyDelta({
            kind: "shape/delta",
            subscriptionId: this.scmResources.subscriptionId,
            offset: 1,
            reset: false,
            upserts: [
              {
                id,
                kernelId: "local",
                scope: "project",
                scopeId: input.projectId,
                kind: "skill",
                name: input.name,
                source: storySkillSource(input.name, input.description ?? "", input.body ?? ""),
                sha256: `sha-${input.name}`,
                updatedAtMs: Date.now(),
              },
            ],
            deletes: [],
          });
          return { skillId: id };
        },
        delete: async (input) => {
          this.#record("control.projects.skills.delete", input);
          const match = this.scmResources.list.filter(
            (r) => r.kind === "skill" && r.scope === "project" && r.name === input.name,
          );
          if (match.length > 0) {
            this.scmResources.applyDelta({
              kind: "shape/delta",
              subscriptionId: this.scmResources.subscriptionId,
              offset: 1,
              reset: false,
              upserts: [],
              deletes: match.map((m) => m.id),
            });
          }
          return { deleted: true };
        },
      },
      bots: {
        upsert: async (input) => {
          this.#record("control.projects.bots.upsert", input);
          runInAction(() => writeStoryBot(this, { ...input, scope: "project", project: input.projectId }));
          return { botId: input.name };
        },
        delete: async (input) => {
          this.#record("control.projects.bots.delete", input);
          runInAction(() => removeStoryBot(this, { ...input, scope: "project", project: input.projectId }));
          return { deleted: true };
        },
      },
      plugins: {
        invoke: async (input) => {
          this.#record("control.projects.plugins.invoke", input);
          return { ok: true as const, value: null };
        },
      },
    },
    sessions: {
      eval: async (input) => {
        this.#record("control.sessions.eval", input);
        return { ok: true as const, turnId: input.requestId, programId: input.requestId };
      },
      cancelEval: async (input) => {
        this.#record("control.sessions.cancelEval", input);
        return { cancelled: true };
      },
      setResident: async (input) => {
        this.#record("control.sessions.setResident", input);
        return { resident: input.resident };
      },
      vacuumBlobs: async (input) => {
        this.#record("control.sessions.vacuumBlobs", input);
        return {
          dryRun: input.dryRun ?? false,
          fileMutates: 0,
          promptMessages: 0,
          promptTexts: 0,
          bytesMoved: 0,
          imageBytesBefore: 0,
          imageBytesAfter: 0,
        };
      },
    },
    connections: {
      create: async (input) => {
        this.#record("control.connections.create", input);
        if (input.source.kind === "mcp") {
          const endpoint = input.source.input ?? "";
          const driver = endpoint.startsWith("http") ? "mcp-http" : "mcp-stdio";
          const script =
            (input.name ? this.#scripts[`${driver}:${input.name}`] : undefined) ??
            (endpoint !== "" ? this.#scripts[endpoint] : undefined) ??
            this.#scripts[driver];
          if (script != null) {
            return (await this.#startFlow("create", script)) as FlowResult<{ readonly connectionId: string }>;
          }
          const root = this.kernel?.root;
          let connectionId = "mcp-added";
          if (root != null) {
            runInAction(() => {
              const given = (input.name ?? "").trim();
              const http = endpoint.startsWith("https://") || endpoint.startsWith("http://");
              const driverName = http ? "mcp-http" : "mcp-stdio";
              const driverSpec =
                root.drivers[driverName] ?? new DriverSpec({ name: driverName, abilityClaim: ["mcp"] });
              root.drivers[driverName] = driverSpec;
              const conn = new ConnectionSpec({ driver: driverSpec, name: given === "" ? "Added MCP" : given });
              conn.configuration = http ? { url: endpoint } : { command: endpoint };
              connectionId = given === "" ? "mcp-added" : `mcp-copy-${Object.keys(root.connections).length}`;
              root.connections[connectionId] = conn;
            });
          }
          return { status: "done", result: { connectionId } };
        }
        const driver = input.source.driver;
        const script = (input.name ? this.#scripts[`${driver}:${input.name}`] : undefined) ?? this.#scripts[driver];
        if (script == null) throw new Error(`no script for ${driver}`);
        return (await this.#startFlow("create", script)) as FlowResult<{ readonly connectionId: string }>;
      },
      patch: async (input) => {
        this.#record("control.connections.patch", input);
        const spec = this.kernel?.root.connections[input.connectionId];
        if (spec != null) {
          runInAction(() => {
            if (input.enabled !== undefined) spec.configuration = { ...spec.configuration, enabled: input.enabled };
            if (input.name !== undefined) spec.name = input.name;
            if (input.settings !== undefined) spec.configuration = { ...spec.configuration, ...input.settings };
            if (input.excludedTools !== undefined) {
              const existing = Array.isArray(spec.configuration?.tools)
                ? (spec.configuration.tools as unknown[]).filter(
                    (r): r is string => typeof r === "string" && !r.trim().startsWith("!"),
                  )
                : [];
              const excludes = input.excludedTools.map((toolName) => `!${toolName}`);
              spec.configuration = { ...spec.configuration, tools: [...existing, ...excludes] };
            }
          });
        }
        return { ok: true as const };
      },
      delete: async (input) => {
        this.#record("control.connections.delete", input);
        const root = this.kernel?.root;
        if (root != null) {
          runInAction(() => {
            delete root.connections[input.connectionId];
          });
        }
        return { deleted: true };
      },
      startAuth: async (input) => {
        this.#record("control.connections.startAuth", input);
        const script = this.#scripts[input.connectionId];
        if (script != null) {
          return (await this.#startFlow("auth", script)) as FlowResult<{ readonly authenticated: true }>;
        }
        return { status: "done", result: { authenticated: true } };
      },
      logout: async (input) => {
        this.#record("control.connections.logout", input);
        return { ok: true as const };
      },
      refreshModels: async (input) => {
        this.#record("control.connections.refreshModels", input);
        return { probed: true };
      },
      refreshAllModels: async () => {
        this.#record("control.connections.refreshAllModels", {});
        return { probedIds: [] };
      },
    },
    grants: {
      create: async (input) => {
        this.#record("control.grants.create", input);
        const createdAtMs = Date.now();
        const grantId = `grant-${createdAtMs}`;
        const expiresAtMs = input.ttlMs === undefined ? null : createdAtMs + input.ttlMs;
        const row = {
          id: grantId,
          kind: input.kind ?? ("grant" as const),
          scope: input.scope,
          scopeKey: input.scopeKey ?? "",
          subject: input.subject,
          createdAtMs,
          expiresAtMs,
          source: "settings" as const,
          label: input.subject.kind,
        };
        this.grants.applyDelta({
          kind: "shape/delta",
          subscriptionId: this.grants.subscriptionId,
          offset: 1,
          reset: false,
          upserts: [
            {
              id: grantId,
              kernelId: "local",
              kind: row.kind,
              scope: row.scope,
              scopeKey: row.scopeKey,
              sessionId: input.scope === "session" ? (input.scopeKey ?? null) : null,
              subjectJson: JSON.stringify(input.subject),
              label: row.label,
              source: row.source,
              createdAtMs: row.createdAtMs,
              expiresAtMs: row.expiresAtMs,
            },
          ],
          deletes: [],
        });
        return { ok: true as const, grantId, row };
      },
      revoke: async (input) => {
        this.#record("control.grants.revoke", input);
        const existed = this.grants.has(input.grantId);
        if (existed) {
          this.grants.applyDelta({
            kind: "shape/delta",
            subscriptionId: this.grants.subscriptionId,
            offset: 1,
            reset: false,
            upserts: [],
            deletes: [input.grantId],
          });
        }
        return { revoked: existed };
      },
    },
    plugins: {
      patch: async (input) => {
        this.#record("control.plugins.patch", input);
        const plugin = this.kernel?.root.plugins[input.plugin];
        if (plugin != null) {
          runInAction(() => {
            if (typeof input.enabled === "boolean") plugin.enabled = input.enabled;
            if (typeof input.foreground === "boolean") Object.assign(plugin, { foreground: input.foreground });
          });
        }
        return { ok: true as const };
      },
      invoke: async (input) => {
        this.#record("control.plugins.invoke", input);
        return { ok: true as const, value: null };
      },
    },
    skills: {
      upsert: async (input) => {
        this.#record("control.skills.upsert", input);
        const id = `skill:kernel:${input.name}`;
        this.scmResources.applyDelta({
          kind: "shape/delta",
          subscriptionId: this.scmResources.subscriptionId,
          offset: 1,
          reset: false,
          upserts: [
            {
              id,
              kernelId: "local",
              scope: "kernel",
              scopeId: "local",
              kind: "skill",
              name: input.name,
              source: storySkillSource(input.name, input.description ?? "", input.body ?? ""),
              sha256: `sha-${input.name}`,
              updatedAtMs: Date.now(),
            },
          ],
          deletes: [],
        });
        return { skillId: id };
      },
      delete: async (input) => {
        this.#record("control.skills.delete", input);
        const match = this.scmResources.list.filter(
          (r) => r.kind === "skill" && r.scope === "kernel" && r.name === input.name,
        );
        if (match.length > 0) {
          this.scmResources.applyDelta({
            kind: "shape/delta",
            subscriptionId: this.scmResources.subscriptionId,
            offset: 1,
            reset: false,
            upserts: [],
            deletes: match.map((m) => m.id),
          });
        }
        return { deleted: true };
      },
    },
    bots: {
      upsert: async (input) => {
        this.#record("control.bots.upsert", input);
        runInAction(() => writeStoryBot(this, { ...input, scope: "home" }));
        return { botId: input.name };
      },
      delete: async (input) => {
        this.#record("control.bots.delete", input);
        runInAction(() => removeStoryBot(this, { ...input, scope: "home" }));
        return { deleted: true };
      },
    },
    registries: {
      searchMcp: async (input) => {
        this.#record("control.registries.searchMcp", input);
        const query = input.query.toLowerCase();
        const servers = [
          {
            name: "dev.sentry/mcp",
            title: "Sentry",
            description: "Errors and traces.",
            install: "https://mcp.sentry.dev/mcp",
          },
          {
            name: "io.github.example/notes",
            title: "Notes",
            description: "Project notes.",
            install: "npx -y notes-mcp",
          },
        ].filter((server) => `${server.name} ${server.title} ${server.description}`.toLowerCase().includes(query));
        return { servers };
      },
    },
  };

  get control(): HarnessClient["control"] {
    return this.#controlImpl as unknown as HarnessClient["control"];
  }

  readonly #flowImpl: PlaneMethods<HarnessClient["flow"]> = {
    submit: async (input) => {
      this.#record("flow.submit", input);
      const entry = this.#flows.get(input.flowId);
      if (entry == null) throw new Error(`unknown flow ${input.flowId}`);
      entry.at += 1;
      return await this.#replyFlow(input.flowId, entry);
    },
    cancel: async (input) => {
      this.#record("flow.cancel", input);
      const entry = this.#flows.get(input.flowId);
      if (entry == null) return { cancelled: false };
      entry.release?.();
      this.#flows.delete(input.flowId);
      return { cancelled: true };
    },
  };

  get flow(): HarnessClient["flow"] {
    return this.#flowImpl as unknown as HarnessClient["flow"];
  }

  readonly #localImpl: PlaneMethods<PlaneClient<LocalContract>> = {
    daemon: {
      shutdown: async () => {
        this.#record("local.daemon.shutdown", {});
        return { pid: 12345 };
      },
    },
    filesystem: {
      pickDirectory: async () => {
        this.#record("local.filesystem.pickDirectory", {});
        return { picked: true, path: OTHER_PROJECT };
      },
    },
    plugins: {
      install: async (input) => {
        this.#record("local.plugins.install", input);
        const spec = input.spec.trim();
        const root = this.kernel?.root;
        if (spec === "" || root == null) throw new Error("Package or path is required.");
        const known: Readonly<
          Record<
            string,
            { readonly name: string; readonly description: string; readonly hasForegroundBot: boolean } | undefined
          >
        > = {
          "@inhuman.tools/plugin-tasks": {
            name: "tasks",
            hasForegroundBot: true,
            description:
              "Structured task checklist for the session with verification criteria and promotion to project tasks.",
          },
          "@inhuman.tools/plugin-fusion": {
            name: "fusion",
            hasForegroundBot: true,
            description:
              "Maintains a live session plan and pulls relevant project memory at the end of each round. Adds /plan.",
          },
          "@inhuman.tools/plugin-goal": {
            name: "goal",
            hasForegroundBot: true,
            description:
              "Keeps the agent working toward a session goal across turns until finished or blocked. Adds /goal.",
          },
          "@inhuman.tools/plugin-offload-tingle": {
            name: "offload-tingle",
            hasForegroundBot: false,
            description:
              "Persistent project memory backed by source citations for saving and searching codebase facts.",
          },
        };
        const seed = known[spec];
        const tail = spec
          .split("/")
          .pop()
          ?.replace(/^inhuman-plugin-|^plugin-/, "");
        const pluginName = seed?.name ?? (tail !== undefined && tail !== "" ? tail : spec);
        runInAction(() => {
          root.plugins[pluginName] = new InstalledPlugin({
            pluginName,
            description: seed?.description ?? "",
            sourceNpm: spec,
            sourceVersion: "0.1.0",
            enabled: true,
            foreground: true,
            hasForegroundBot: seed?.hasForegroundBot ?? false,
          });
        });
        return { plugin: pluginName, npmName: spec };
      },
      remove: async (input) => {
        this.#record("local.plugins.remove", input);
        const root = this.kernel?.root;
        if (root != null && input.plugin !== "") {
          runInAction(() => {
            delete root.plugins[input.plugin];
          });
        }
        return { removed: true };
      },
    },
    remote: {
      startLogin: async (input) => {
        this.#record("local.remote.startLogin", input);
        const script = this.#scripts.remote;
        if (script != null) {
          return (await this.#startFlow("auth", script)) as FlowResult<{
            readonly email: string;
            readonly machineId: string;
          }>;
        }
        return { status: "done", result: { email: "ada@example.com", machineId: "mac-1" } };
      },
      logout: async () => {
        this.#record("local.remote.logout", {});
        return { wasLoggedIn: true };
      },
    },
  };

  get local(): PlaneClient<LocalContract> | null {
    return this.contour === "local" && !this.isRemote
      ? (this.#localImpl as unknown as PlaneClient<LocalContract>)
      : null;
  }

  assetUrl(sessionId: string, kind: "blobs" | "visuals" | "attachments", id: string): string {
    return `/assets/sessions/${encodeURIComponent(sessionId)}/${kind}/${encodeURIComponent(id)}`;
  }

  fetchAsset(_sessionId: string, _kind: "blobs" | "visuals" | "attachments", _id: string): Promise<Response> {
    return Promise.resolve(new Response("", { status: 404 }));
  }

  blobPort(): BlobAssetPort {
    return {
      sessionId: () => this.session?.root.sessionId ?? this.session?.root.uuid ?? null,
      loadBlob: async () => null,
    };
  }

  visualPort(): VisualAssetPort {
    return {
      sessionId: () => this.session?.root.sessionId ?? this.session?.root.uuid ?? null,
      loadVisual: async () => null,
    };
  }

  attachmentPort(): AttachmentAssetPort {
    return {
      sessionId: () => this.session?.root.sessionId ?? this.session?.root.uuid ?? null,
      viewerUrl: "/viewer.html",
      downloadAttachment: async () => undefined,
    };
  }

  async createSession(
    input: Parameters<HarnessClient["runtime"]["sessions"]["create"]>[0],
  ): Promise<{ readonly sessionId: string }> {
    return await this.runtime.sessions.create(input);
  }

  look(): void {}

  /** A worker's document, as the daemon would sync it. One that is not built is unreachable. */
  async peek(sessionId: string): Promise<{ doc: SessionDocument; release: () => void }> {
    const doc = this.#peeks.get(sessionId) ?? this.#sessions.get(sessionId);
    if (doc == null) throw new Error(`no session ${sessionId}`);
    return { doc, release: () => undefined };
  }

  /** The daemon's feed for one program: its run, served as frames. A program with no run kept has no graph. */
  workflow(
    sessionId: string,
    jobId: string,
    onGraph: (graph: RegionGraph | null, done: boolean) => void,
    signal: AbortSignal,
  ): void {
    const root = this.#sessions.get(sessionId)?.root;
    const program =
      root == null
        ? undefined
        : turnsOldestFirst(root)
            .flatMap((held) => [...held.doneWork, ...held.queue])
            .find((chunk): chunk is ProgrammaticJob => chunk instanceof ProgrammaticJob && chunk.uuid === jobId);
    const run = program === undefined ? undefined : this.#workflows[program.toolCallId];
    if (program === undefined || run === undefined) onGraph(null, true);
    else serveWorkflow(run, () => program.toolCalls, onGraph, signal);
  }

  async follow(target: RouteTarget): Promise<void> {
    runInAction(() => {
      this.requestedTarget = target;
      if (this.#holdAttaching) return;
      const sessionId = "sessionId" in target ? target.sessionId : null;
      const path = "path" in target ? target.path : null;
      const opened = sessionId == null ? null : (this.#sessions.get(sessionId) ?? null);
      this.target = target;
      this.project = path == null ? null : (this.projects.get(path) ?? null);
      this.session = opened;
      this.attaching = false;
    });
  }

  #record(method: string, params: unknown): void {
    this.calls.push({ method, params });
    if (this.#refuse) throw new Error("Request refused.");
  }

  #requireSession(sessionId: string): SessionDocument {
    const doc = this.#sessions.get(sessionId) ?? (this.session?.root.sessionId === sessionId ? this.session : null);
    if (doc == null) throw new Error(`unknown session ${sessionId}`);
    return doc;
  }

  #applySessionSettings(
    root: SessionRoot,
    patch: {
      readonly model?: string | null;
      readonly connectionId?: string | null;
      readonly reasoningEffort?: string | null;
      readonly context?: string | null;
      readonly mode?: string | null;
    },
  ): void {
    const proposals: Array<
      | { readonly form: "kv-set"; readonly key: string; readonly value: string }
      | { readonly form: "kv-clear"; readonly key: string }
    > = [];
    const push = (key: string, val: string | null | undefined): void => {
      if (val === undefined) return;
      proposals.push(val === null ? { form: "kv-clear", key } : { form: "kv-set", key, value: val });
    };
    push("model", patch.model);
    push("connection", patch.connectionId);
    push("reasoningEffort", patch.reasoningEffort);
    push("context", patch.context);
    push("mode", patch.mode);
    if (proposals.length > 0) root.applyKvs(proposals);
  }

  async #startFlow(kind: "create" | "auth", script: readonly ConnectReply[]): Promise<FlowResult<unknown>> {
    const flowId = `flow-${this.#flows.size + 1}-${this.calls.length}`;
    const entry = { kind, sessionId: this.session?.root.sessionId ?? null, script, at: 0 };
    return await this.#replyFlow(flowId, entry);
  }

  async #replyFlow(
    flowId: string,
    entry: {
      readonly kind: "create" | "auth";
      readonly sessionId: string | null;
      readonly script: readonly ConnectReply[];
      at: number;
      release?: () => void;
    },
  ): Promise<FlowResult<unknown>> {
    let reply = entry.script.at(entry.at);
    while (typeof reply === "object" && reply != null && "after" in reply) {
      const wait: number = reply.after;
      await new Promise((resolve) => setTimeout(resolve, wait));
      reply = reply.next;
    }
    if (reply == null || (typeof reply === "object" && "refused" in reply)) {
      this.#flows.delete(flowId);
      return { status: "cancelled" };
    }
    if (typeof reply === "object" && "fail" in reply) {
      this.#flows.delete(flowId);
      throw new Error(reply.fail);
    }
    if (typeof reply === "object" && "hang" in reply) {
      this.#flows.set(flowId, entry);
      return await new Promise<FlowResult<unknown>>((resolve) => {
        entry.release = () => resolve({ status: "cancelled" });
      });
    }
    if (typeof reply === "object" && "done" in reply) {
      this.#flows.delete(flowId);
      const { done, wire } = reply;
      runInAction(() => {
        if (wire != null && this.kernel != null) {
          addWire(this.kernel.root, wire);
          stampWire(this.kernel, wire);
        }
        if (entry.sessionId != null) {
          const opened = this.#sessions.get(entry.sessionId);
          opened?.root.applyKvs([{ form: "kv-set", key: "connection", value: done }]);
        }
      });
      return entry.kind === "auth"
        ? { status: "done", result: { authenticated: true } }
        : { status: "done", result: { connectionId: done } };
    }
    const step = ("rawStep" in reply ? reply.rawStep : reply) as FlowStep;
    this.#flows.set(flowId, entry);
    return { status: "needs_input", flowId, expiresAtMs: Date.now() + 300_000, step };
  }

  /** The type the frame asks for; the story dial serves its whole read surface. */
  get asDial(): Dial {
    return this as unknown as Dial;
  }
}

function applyStoryConfig(root: KernelRoot, args: Record<string, unknown>): void {
  const pushKv = (key: string, val: unknown): void => {
    if (val === undefined) return;
    if (val === null) root.applyKvs([{ form: "kv-clear", key }]);
    else if (typeof val === "string") root.applyKvs([{ form: "kv-set", key, value: val }]);
    else if (typeof val === "boolean") root.applyKvs([{ form: "kv-set", key, value: val ? "true" : "false" }]);
  };
  pushKv("model", args.defaultModel);
  pushKv("connection", args.defaultConnectionId);
  pushKv("reasoningEffort", args.defaultReasoningEffort);
  pushKv("context", args.defaultContext);
  pushKv("judgeConnection", args.judgeConnectionId);
  pushKv("judgeModel", args.judgeModel);
  pushKv("decisionConnection", args.decisionConnectionId);
  pushKv("decisionModel", args.decisionModel);
  pushKv("embeddingMode", args.embeddingMode);
  pushKv("embeddingConnection", args.embeddingConnectionId);
  pushKv("embeddingModel", args.embeddingModel);
  pushKv("summaryConnection", args.summaryConnectionId);
  pushKv("summaryModel", args.summaryModel);
  pushKv("auxiliaryOnboardingDone", args.auxiliaryOnboardingDone);
  pushKv("web-search-connection", args.webSearchConnectionId);
  pushKv("web-extract-connection", args.webExtractConnectionId);
  pushKv("web.keyless_fallback", args.webKeylessFallback);
  if (typeof args.compact === "string") root.compactStrategy = args.compact;
  if (typeof args.compactKeepTurns === "number") root.compactKeepTurns = args.compactKeepTurns;
  if (typeof args.retryMaxAttempts === "number") root.retryMaxAttempts = args.retryMaxAttempts;
  if (typeof args.retryBackgroundMaxAttempts === "number") {
    root.retryBackgroundMaxAttempts = args.retryBackgroundMaxAttempts;
  }
  if (args.authorization !== undefined) {
    root.authorizationJson = args.authorization === null ? "" : JSON.stringify(args.authorization);
  }
  if (typeof args.contextGlowRemaining === "string") root.contextGlowRemaining = args.contextGlowRemaining;
  if (typeof args.autoModeClassifier === "string") root.autoModeClassifier = args.autoModeClassifier;
  if (
    args.defaultPermissionMode === "manual" ||
    args.defaultPermissionMode === "auto" ||
    args.defaultPermissionMode === "yolo"
  ) {
    root.defaultPermissionMode = args.defaultPermissionMode;
  }
  if (typeof args.approvalAskThrottleMs === "number") root.approvalAskThrottleMs = args.approvalAskThrottleMs;
  if (typeof args.shellTailBytes === "number") root.shellTailBytes = args.shellTailBytes;
  if (args.superKey === "ctrl" || args.superKey === "cmd") root.superKey = args.superKey;
  if (typeof args.hideFloorTools === "boolean") root.hideFloorTools = args.hideFloorTools;
  if (typeof args.statusline === "string") root.statusline = args.statusline;
  if (typeof args.statuslineRefresh === "string") root.statuslineRefresh = args.statuslineRefresh;
  if (typeof args.speculativePolicyProcessingTools === "number") {
    root.speculativePolicyProcessingTools = args.speculativePolicyProcessingTools;
  }
  if (typeof args.textOnlyContinue === "boolean") root.reActLoopIntentDetectedTrigger.enabled = args.textOnlyContinue;
  if (args.compactTriggers != null && typeof args.compactTriggers === "object") {
    const triggers = args.compactTriggers as { readonly hard?: unknown; readonly soft?: unknown };
    if (typeof triggers.hard === "string") root.compactTriggers.hard = triggers.hard;
    if (typeof triggers.soft === "string") root.compactTriggers.soft = triggers.soft;
  }
}

function writeStoryBot(dial: StoryDial, args: Record<string, unknown>): void {
  const name = typeof args.name === "string" ? args.name : "";
  if (name === "") return;
  const bot = new BotSpec({
    name,
    description: typeof args.description === "string" ? args.description : "",
    instructions: prompt.system`${typeof args.instructions === "string" ? args.instructions : ""}`,
    recipeScope: args.recipeScope === "project" || args.recipeScope === "global" ? args.recipeScope : "session",
    tools: stringList(args.tools),
    skills: stringList(args.skills),
    keepAlive: args.keepAlive === true,
    mcpJson: mcpJsonOf(args.mcp),
  });
  const record = storyBots(dial, args);
  if (record != null) record[name] = bot;
}

function removeStoryBot(dial: StoryDial, args: Record<string, unknown>): void {
  const name = typeof args.name === "string" ? args.name : "";
  const record = storyBots(dial, args);
  if (record != null && name !== "") delete record[name];
}

function storyBots(dial: StoryDial, args: Record<string, unknown>): Record<string, BotSpec> | null {
  if (args.scope === "project") {
    const path = typeof args.project === "string" ? args.project : "";
    return dial.projects.get(path)?.root.bots ?? dial.project?.root.bots ?? null;
  }
  return dial.kernel?.root.bots ?? null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function mcpJsonOf(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return "";
  return JSON.stringify(value);
}
