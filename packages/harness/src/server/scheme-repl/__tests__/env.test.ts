/** harness/scheme-repl: positional toolkit, identity-as-data dispatch, trampoline fan-out. */
import { exec, execState } from "@here.build/arrival";
import { AString } from "@here.build/arrival/reflect-internals";
import {
  AGENT_ASK,
  AGENT_SEND,
  BotCallJob,
  CallJob,
  ProgrammaticJob,
  SuccessfulOutcome,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import {
  boundToolsOf,
  machineRuntimeSchemeCapability,
  replRuntimeOf,
  SCHEME_RESERVED_TOOL_NAMES,
  type SchemeReplHost,
  filePathOf,
  interpretSchemeRepl,
  webToolsSchemeCapability,
} from "@inhuman.tools/harness-scheme";
import { DoorSession } from "@inhuman.tools/substrate/doors";
import { reaction } from "mobx";
import { describe, expect, it } from "vitest";

import { catalogRecipe } from "#harness/tool-catalog/index.js";

import { localToolCatalog } from "../../__tests__/helpers/local-plugins.js";
import { KernelToolCatalog } from "../../toolkit/tool-table.js";

const YES_NO = {
  type: "object",
  properties: { answer: { type: "string", enum: ["yes", "no"] } },
  required: ["answer"],
  additionalProperties: false,
} as const;

type Tape = Array<{ kind: string; payload: unknown }>;

function catalogOf(pack: boolean): KernelToolCatalog {
  const catalog = localToolCatalog();
  catalog.connectionHost = {
    connectionEntries: [
      {
        wireName: "mcp__mail__search",
        description: "search mail",
        parameters: { type: "object", properties: {} },
        class: "read",
        source: { kind: "connection", connectionKey: "mail", serverToolName: "search" },
      },
      {
        wireName: "mcp__mail__send",
        description: "send mail",
        parameters: { type: "object", properties: {} },
        class: "write",
        source: { kind: "connection", connectionKey: "mail", serverToolName: "send" },
      },
    ],
  };
  if (pack) {
    catalog.replacePack([
      {
        wireName: "ping",
        description: "ping",
        parameters: { type: "object", properties: {} },
        class: "read",
        source: { kind: "pack", pluginName: "eval-pack" },
      },
    ]);
  }
  return catalog;
}

function hostOf(
  tape: Tape,
  opts?: { readonly pack?: boolean; readonly readonly?: boolean; readonly admit?: SchemeReplHost["admit"] },
): SchemeReplHost {
  return {
    catalog: catalogOf(opts?.pack === true),
    root: "/tmp",
    extraCapabilities: [machineRuntimeSchemeCapability, webToolsSchemeCapability],
    doors: new DoorSession(),
    readonly: opts?.readonly === true,
    connectionModels(connection) {
      tape.push({ kind: "connectionModels", payload: { connection } });
      if (connection === "missing") throw new Error(`unknown connection ${connection}`);
      return connection === "openai" ? ["chatgpt-5.6-luna", "chatgpt-5.6-terra"] : [];
    },
    notify(note) {
      tape.push({ kind: "notify", payload: note.message });
    },
    admit:
      opts?.admit ??
      ((call) => {
        const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
        tape.push({ kind: "invoke", payload: { name: call.function.name, args } });
        const value =
          call.function.name === "shell"
            ? { command: args.command, cwd: args.cwd }
            : call.function.name === "grep"
              ? ["src/a.ts"]
              : `${call.function.name}:${call.function.arguments}`;
        return new SystemToolJob({
          name: call.function.name,
          toolCallId: call.id,
          completed: true,
          humanApprove: true,
          outcomeJson: JSON.stringify({ ok: true, value }),
        });
      }),
  };
}

let jobs = 0;

/** Scheme verbs parent the call themselves. Settle it here so the verb can return. */
function watchSpawns(job: ProgrammaticJob, tape: Tape): () => void {
  return reaction(
    () => [...job.children],
    (children) => {
      for (const node of children) {
        if (!(node instanceof CallJob) || node.completed) continue;
        tape.push({
          kind: "spawn",
          payload: {
            name: node.name,
            kind: node instanceof BotCallJob ? "bot" : "agent",
            args: { ...(node.args ?? {}) },
            voidLegal: node.voidLegal,
            readonly: node.readonly,
            responseSchema: node.responseSchema,
            botName: node instanceof BotCallJob ? node.botName : null,
          },
        });
        node.settleResult(
          new SuccessfulOutcome({
            valueJson: JSON.stringify(`${node.name}:${JSON.stringify(node.args ?? {})}`),
          }),
        );
      }
    },
  );
}

function spawned(
  name: string,
  kind: "bot" | "agent",
  args: Record<string, unknown>,
  flags: {
    readonly desk?: boolean;
    readonly schema?: Readonly<Record<string, unknown>>;
    readonly botName?: string;
  } = {},
): {
  name: string;
  kind: "bot" | "agent";
  args: Record<string, unknown>;
  voidLegal: boolean;
  readonly: boolean;
  responseSchema: Readonly<Record<string, unknown>> | null;
  botName: string | null;
} {
  return {
    name,
    kind,
    args,
    voidLegal: name === AGENT_SEND,
    readonly: flags.desk === true,
    responseSchema: flags.schema ?? null,
    botName: flags.botName ?? null,
  };
}

function joined(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify(args)}`;
}

async function run(expr: string, tape: Tape, writable = true, pack = false): Promise<unknown> {
  const host = hostOf(tape, { pack, readonly: !writable });
  const job = new ProgrammaticJob({ toolCallId: `env-${(jobs += 1)}`, argsJson: "{}" });
  const stop = watchSpawns(job, tape);
  try {
    const runtime = replRuntimeOf(job, host);
    runtime.arm({ watching: false, moduleRoot: undefined });
    const signal = new AbortController().signal;
    runtime.beginTick({ signal, origin: 0, maxInternalCalls: undefined });
    const values = await exec(expr, { capabilities: runtime.capabilities, config: runtime.config, signal });
    return values[values.length - 1];
  } finally {
    stop();
  }
}

async function door(act: () => Promise<unknown>): Promise<string> {
  try {
    await act();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("harness/scheme-repl", () => {
  it("grep record rest accepts :path and :glob as keywords", async () => {
    const tape: Tape = [];
    const result = await run('(grep "assumptions" :glob "*.ts" :path "kley")', tape);
    const invokes = tape
      .filter((row) => row.kind === "invoke")
      .map((row) => row.payload as { name: string; args: Record<string, unknown> });
    expect({ result, invokes }).toEqual({
      result: ["src/a.ts"],
      invokes: [{ name: "grep", args: { pattern: "assumptions", glob: "*.ts", path: "kley" } }],
    });
  });

  it("web_search record rest accepts :numResults without leaking provenance", async () => {
    const tape: Tape = [];
    const result = await run('(web_search "tea" :numResults 3)', tape);
    const invokes = tape
      .filter((row) => row.kind === "invoke")
      .map((row) => row.payload as { name: string; args: Record<string, unknown> });
    expect({ result, invokes }).toEqual({
      result: 'web_search:{"query":"tea","numResults":3}',
      invokes: [{ name: "web_search", args: { query: "tea", numResults: 3 } }],
    });
  });

  it("stores caller-authored descriptions on disposable agent calls without changing their worker brief", async () => {
    const calls: Tape = [];
    await run(
      '(agent/call \'reviewer "Exact full brief. Source stays here." :description "  Review auth boundaries.  " :model "local/reviewer")',
      calls,
    );
    await run(
      '(agent/ask \'reviewer "Another exact brief." (dict :answer (s/enum "yes" "no")) :description "Check the failure path." :readonly #t)',
      calls,
    );
    const rejected = await door(() => run('(agent/ask \'reviewer "Do not spawn." :description 42)', calls));
    expect({ calls: calls.filter((entry) => entry.kind === "spawn").map((entry) => entry.payload), rejected }).toEqual({
      calls: [
        spawned(AGENT_SEND, "agent", {
          spec: "reviewer",
          message: "Exact full brief. Source stays here.",
          description: "Review auth boundaries.",
          model: "local/reviewer",
        }),
        spawned(
          AGENT_ASK,
          "agent",
          {
            spec: "reviewer",
            message: "Another exact brief.",
            description: "Check the failure path.",
          },
          { desk: true, schema: YES_NO },
        ),
      ],
      rejected: expect.stringMatching(/agent\/ask: :description/),
    });
  });

  it("dispatch: toolkit positionals, MCP/pack identity, bot/send/ask and agent/call/ask; readonly desk drops write_file, edit_file, shell, and mcp write; doors the rest", async () => {
    const calls: Tape = [];

    const read = await run('(read_file "src/a.ts" :offset 2 :limit 10)', calls);
    const written = await run('(write_file "out.txt" "hello")', calls);
    const edited = await run('(edit_file "out.txt" "hello" "hi" :replace_all #t)', calls);
    const sh = await run('(shell "echo hi" :cwd "bin")', calls);
    const mcp = await run("(mcp/call 'mail 'search :q \"inbox\")", calls);
    const mcpDict = await run("(mcp/call 'mail 'search (dict :q \"inbox\"))", calls);
    const pack = await run("(ping)", calls, true, true);
    const wire = await run("(mcp/call 'mail 'search :q \"inbox\")", calls);
    const sent = await run('(bot/send \'reviewer "look at the diff")', calls);
    const asked = await run('(bot/ask \'reviewer "look at the diff")', calls);
    const messaged = await run('(agent/message \'reviewer "aside")', calls);
    const responded = await door(() => run('(agent/respond "req-1" "pong")', calls));
    const voided = await run('(agent/void "req-1")', calls);
    const notified = await run('(agent/notify "req-1" "tick")', calls);
    const omittedAsk = await run('(bot/ask "classify this")', calls);
    const typedAsk = await run('(bot/ask "pick" (dict :answer (s/enum "yes" "no")))', calls);
    const askRoOmitted = await run('(bot/ask "classify this" :readonly #t)', calls);
    const askRoNamed = await run('(bot/ask \'reviewer "look at the diff" :readonly #t)', calls);
    const askRoFlag = await run('(bot/ask "pick" :readonly #t)', calls);
    const askRoTyped = await run('(bot/ask "pick" (dict :answer (s/enum "yes" "no")) :readonly #t)', calls);
    const askRoOff = await run('(bot/ask "classify this" :readonly #f)', calls);
    const writtenOpen = await run('(write_file "out.txt" "hello")', calls);
    const shReadonly = await door(() => run('(shell "echo hi")', calls, false));
    const oneShotSent = await run('(agent/call \'reviewer "look at the diff")', calls);
    const oneShotAsked = await run('(agent/ask \'reviewer "look at the diff")', calls);
    const oneShotRoNamed = await run('(agent/ask \'reviewer "look at the diff" :readonly #t)', calls);
    const oneShotRoFlag = await run('(agent/ask \'reviewer "pick" :readonly #t)', calls);
    const oneShotRoTyped = await run(
      '(agent/ask \'reviewer "pick" (dict :answer (s/enum "yes" "no")) :readonly #t)',
      calls,
    );
    const oneShotSchema = await run('(agent/ask \'reviewer "pick" (dict :answer (s/enum "yes" "no")))', calls);
    const oneShotRoOff = await run('(agent/ask \'reviewer "look at the diff" :readonly #f)', calls);
    const modelSent = await run('(agent/call \'reviewer "look" :model "openai/chatgpt-5.6-luna")', calls);
    const modelAsked = await run('(agent/ask \'reviewer "look" :readonly #t :model "openai/chatgpt-5.6-luna")', calls);
    const continuedAwait = await run("(agent/continue 'worker-1)", calls);
    const continuedMsg = await run(
      '(agent/continue "worker-1" "follow up" (dict :answer (s/enum "yes" "no")) :readonly #t :model "openai/chatgpt-5.6-luna" :description "Continue check.")',
      calls,
    );
    const logged = await run('(agent/log "worker-1" :offset 10 :length 200)', calls);
    const recalled = await run('(context_recall "agent:worker-1" :offset 0 :length 500)', calls);
    const listed = await run("(connection/models 'openai)", calls);
    const notifiedSelf = await run('(self/notify "merged #412")', calls);

    const nested = await door(() => run("(scheme_repl)", calls));
    const toolkit = await door(() => run("(read_file)", calls));
    const awaitSym = await door(() => run("(await)", calls));
    const deskWrite = await door(() => run('(write_file "out.txt" "hello")', calls, false));
    const deskEdit = await door(() => run('(edit_file "out.txt" "hello" "hi")', calls, false));
    const oneShotOmitted = await door(() => run('(agent/ask "just a message")', calls));
    const oneShotStray = await door(() => run('(agent/ask \'reviewer :readonly "look")', calls));
    const oneShotMissing = await door(() => run("(agent/ask :readonly #t)", calls));
    const oneShotMisplaced = await door(() => run('(agent/ask :readonly "classify")', calls));
    const continueMissing = await door(() => run("(agent/continue)", calls));
    const continueMisplaced = await door(() => run("(agent/continue :readonly #t)", calls));
    const logBadOffset = await door(() => run('(agent/log "worker-1" :offset "ten")', calls));
    const logMissing = await door(() => run("(agent/log :offset 0)", calls));
    const askStray = await door(() => run('(bot/ask \'reviewer :readonly "look")', calls));
    const askMissing = await door(() => run("(bot/ask :readonly #t)", calls));
    const askMisplaced = await door(() => run('(bot/ask :readonly "classify")', calls));
    const askPin = await door(() => run('(bot/ask \'reviewer "look" :readonli #t)', calls));
    const modelsMissing = await door(() => run("(connection/models 'missing)", calls));
    const modelBare = await door(() => run('(agent/call \'reviewer "look" :model)', calls));

    let live = 0;
    let peak = 0;
    const host = hostOf([], {
      admit(call) {
        live += 1;
        peak = Math.max(peak, live);
        const args = JSON.parse(call.function.arguments) as { path?: string };
        const inner = new SystemToolJob({
          name: call.function.name,
          toolCallId: call.id,
          humanApprove: true,
          outcomeJson: JSON.stringify({
            ok: true,
            value: `${call.function.name}:${args.path ?? ""}`,
          }),
        });
        setTimeout(() => {
          live -= 1;
          inner.markComplete();
        }, 40);
        return inner;
      },
    });
    const mapJob = new ProgrammaticJob({ toolCallId: "map", argsJson: "{}" });
    const mapRuntime = replRuntimeOf(mapJob, host);
    mapRuntime.arm({ watching: false, moduleRoot: undefined });
    const mapSignal = new AbortController().signal;
    mapRuntime.beginTick({ signal: mapSignal, origin: 0, maxInternalCalls: undefined });
    const mapped = (
      await exec('(map read_file \'("a.ts" "b.ts" "c.ts"))', {
        capabilities: mapRuntime.capabilities,
        config: mapRuntime.config,
        signal: mapSignal,
      })
    ).at(-1);

    const stampJob = new ProgrammaticJob({ toolCallId: "stamp", argsJson: "{}" });
    const stampRuntime = replRuntimeOf(stampJob, hostOf(calls));
    stampRuntime.arm({ watching: false, moduleRoot: undefined });
    const stampSignal = new AbortController().signal;
    stampRuntime.beginTick({ signal: stampSignal, origin: 0, maxInternalCalls: undefined });
    const kept = await execState('(read_file "src/a.ts")', {
      capabilities: stampRuntime.capabilities,
      config: stampRuntime.config,
      signal: stampSignal,
    });
    const dropped = await execState('(string-append (read_file "src/a.ts") "!")', {
      capabilities: stampRuntime.capabilities,
      config: stampRuntime.config,
      signal: stampSignal,
    });
    const keptValue = kept.values[0];
    const droppedValue = dropped.values[0];
    const restamped = keptValue instanceof AString ? keptValue.withProvenance(new Set([1])) : keptValue;

    const recipeCatalog = new KernelToolCatalog();
    recipeCatalog.replaceRecipes([
      catalogRecipe({
        name: "echo",
        recipeScope: "session",
        category: "internal",
        capabilities: [{ name: "ping" }],
        invokes: [],
      }),
    ]);
    const mail = localToolCatalog();
    mail.connectionHost = {
      connectionEntries: [
        {
          wireName: "mcp__mail__search",
          description: "search mail",
          parameters: { type: "object", properties: {} },
          class: "read",
          source: { kind: "connection", connectionKey: "mail", serverToolName: "search" },
        },
        {
          wireName: "mcp__mail__send",
          description: "send mail",
          parameters: { type: "object", properties: {} },
          class: "write",
          source: { kind: "connection", connectionKey: "mail", serverToolName: "send" },
        },
      ],
    };
    const open = boundToolsOf(mail);
    const readonlyDesk = boundToolsOf(mail, { readonly: true });

    const catalog = localToolCatalog();
    const admitted: string[] = [];
    function interpretHost(readonly: boolean): SchemeReplHost {
      return {
        catalog,
        root: "/tmp",
        extraCapabilities: [machineRuntimeSchemeCapability, webToolsSchemeCapability],
        doors: new DoorSession(),
        readonly,
        admit: (call) => {
          admitted.push(call.function.name);
          return new SystemToolJob({
            name: call.function.name,
            toolCallId: call.id,
            completed: true,
            humanApprove: true,
            outcomeJson: JSON.stringify({ ok: true, value: "ok" }),
          });
        },
      };
    }
    const writeRo = new ProgrammaticJob({
      toolCallId: "w-ro",
      argsJson: JSON.stringify({ description: "test", expr: '(write_file "x" "y")' }),
    });
    await interpretSchemeRepl(writeRo, interpretHost(true));
    const roAdmitted = [...admitted];
    admitted.length = 0;
    const writeOpen = new ProgrammaticJob({
      toolCallId: "w-open",
      argsJson: JSON.stringify({ description: "test", expr: '(write_file "x" "y")' }),
    });
    await interpretSchemeRepl(writeOpen, interpretHost(false));
    const openAdmitted = [...admitted];
    admitted.length = 0;
    const shRo = new ProgrammaticJob({
      toolCallId: "sh",
      argsJson: JSON.stringify({ description: "test", expr: '(shell "true")' }),
    });
    await interpretSchemeRepl(shRo, interpretHost(true));

    expect({
      toolkit: { read, written, edited, sh },
      identity: { mcp, mcpDict, pack, wire },
      agent: { sent, asked, messaged, responded, voided, notified, omittedAsk, typedAsk },
      readonlyAsk: { askRoOmitted, askRoNamed, askRoFlag, askRoTyped, askRoOff, writtenOpen, shReadonly },
      oneShot: {
        oneShotSent,
        oneShotAsked,
        oneShotRoNamed,
        oneShotRoFlag,
        oneShotRoTyped,
        oneShotSchema,
        oneShotRoOff,
        modelSent,
        modelAsked,
        continuedAwait,
        continuedMsg,
        logged,
        recalled,
        listed,
      },
      notify: { value: notifiedSelf, notes: calls.filter((row) => row.kind === "notify") },
      map: { value: mapped, peak },
      path: {
        kept: filePathOf(keptValue),
        restamped: filePathOf(restamped),
        dropped: filePathOf(droppedValue),
        droppedText: String(
          droppedValue != null && typeof droppedValue === "object" && "valueOf" in droppedValue
            ? (droppedValue as { valueOf: () => unknown }).valueOf()
            : droppedValue,
        ),
      },
      desk: {
        write: open.has("write_file"),
        edit: open.has("edit_file"),
        shell: open.has("shell"),
        send: open.has("mcp__mail__send"),
        search: open.has("mcp__mail__search"),
        deskWrite: readonlyDesk.has("write_file"),
        deskEdit: readonlyDesk.has("edit_file"),
        deskShell: readonlyDesk.has("shell"),
        deskSend: readonlyDesk.has("mcp__mail__send"),
        deskSearch: readonlyDesk.has("mcp__mail__search"),
        askSig: open.get("agent__ask")?.signature().signatureText,
        recallSig: open.get("context_recall")?.signature().signatureText,
      },
      wires: {
        callEcho: recipeCatalog.catalogEntry("call__echo__ping"),
        boundCall: boundToolsOf(recipeCatalog).has("call__echo__ping"),
        boundSend: boundToolsOf(recipeCatalog).has("agent__send"),
      },
      interpret: {
        catalogWrite: catalog.catalogEntry("write_file") != null,
        roOk: JSON.parse(writeRo.receiptJson ?? "null").ok,
        roText: JSON.parse(writeRo.receiptJson ?? "null").text,
        roInv: writeRo.toolCalls.map((row) => row.name),
        roAdmitted,
        openOk: JSON.parse(writeOpen.receiptJson ?? "null").ok,
        openInv: writeOpen.toolCalls.map((row) => row.name),
        openAdmitted,
        shOk: JSON.parse(shRo.receiptJson ?? "null").ok,
        shAdmitted: admitted,
      },
      spawns: calls.filter((row) => row.kind === "spawn").map((row) => row.payload),
      modelCalls: calls.filter((row) => row.kind === "connectionModels"),
      doors: {
        nested,
        toolkit,
        awaitSym,
        deskWrite,
        deskEdit,
        oneShotOmitted,
        oneShotStray,
        oneShotMissing,
        oneShotMisplaced,
        continueMissing,
        continueMisplaced,
        logBadOffset,
        logMissing,
        askStray,
        askMissing,
        askMisplaced,
        askPin,
        modelsMissing,
        modelBare,
      },
    }).toEqual({
      toolkit: {
        read: 'read_file:{"path":"src/a.ts","offset":2,"limit":10}',
        written: 'write_file:{"path":"out.txt","content":"hello"}',
        edited: 'edit_file:{"path":"out.txt","old_string":"hello","new_string":"hi","replace_all":true}',
        sh: { command: "echo hi", cwd: "bin" },
      },
      identity: {
        mcp: 'mcp__mail__search:{"q":"inbox"}',
        mcpDict: 'mcp__mail__search:{"q":"inbox"}',
        pack: "ping:{}",
        wire: 'mcp__mail__search:{"q":"inbox"}',
      },
      agent: {
        sent: joined(AGENT_SEND, { spec: "reviewer", message: "look at the diff" }),
        asked: joined(AGENT_ASK, { spec: "reviewer", message: "look at the diff" }),
        messaged: 'agent__message:{"targetName":"reviewer","message":"aside"}',
        responded: expect.stringMatching(/agent__respond JSON tool/),
        voided: 'agent__void:{"requestId":"req-1"}',
        notified: 'agent__notify:{"requestId":"req-1","message":"tick"}',
        omittedAsk: joined(AGENT_ASK, { message: "classify this" }),
        typedAsk: joined(AGENT_ASK, { message: "pick" }),
      },
      readonlyAsk: {
        askRoOmitted: joined(AGENT_ASK, { message: "classify this" }),
        askRoNamed: joined(AGENT_ASK, { spec: "reviewer", message: "look at the diff" }),
        askRoFlag: joined(AGENT_ASK, { message: "pick" }),
        askRoTyped: joined(AGENT_ASK, { message: "pick" }),
        askRoOff: joined(AGENT_ASK, { message: "classify this" }),
        writtenOpen: 'write_file:{"path":"out.txt","content":"hello"}',
        shReadonly: expect.stringMatching(/shell|not a tool|readonly|door/i),
      },
      oneShot: {
        oneShotSent: joined(AGENT_SEND, { spec: "reviewer", message: "look at the diff" }),
        oneShotAsked: joined(AGENT_ASK, { spec: "reviewer", message: "look at the diff" }),
        oneShotRoNamed: joined(AGENT_ASK, { spec: "reviewer", message: "look at the diff" }),
        oneShotRoFlag: joined(AGENT_ASK, { spec: "reviewer", message: "pick" }),
        oneShotRoTyped: joined(AGENT_ASK, { spec: "reviewer", message: "pick" }),
        oneShotSchema: joined(AGENT_ASK, { spec: "reviewer", message: "pick" }),
        oneShotRoOff: joined(AGENT_ASK, { spec: "reviewer", message: "look at the diff" }),
        modelSent: joined(AGENT_SEND, { spec: "reviewer", message: "look", model: "openai/chatgpt-5.6-luna" }),
        modelAsked: joined(AGENT_ASK, { spec: "reviewer", message: "look", model: "openai/chatgpt-5.6-luna" }),
        continuedAwait: joined(AGENT_ASK, { target: "worker-1" }),
        continuedMsg: joined(AGENT_ASK, {
          target: "worker-1",
          message: "follow up",
          description: "Continue check.",
          model: "openai/chatgpt-5.6-luna",
        }),
        logged: 'context_recall:{"ref":"agent:worker-1","offset":10,"length":200}',
        recalled: 'context_recall:{"ref":"agent:worker-1","offset":0,"length":500}',
        listed: ["chatgpt-5.6-luna", "chatgpt-5.6-terra"],
      },
      notify: { value: undefined, notes: [{ kind: "notify", payload: "merged #412" }] },
      map: { value: ["read_file:a.ts", "read_file:b.ts", "read_file:c.ts"], peak: 3 },
      path: {
        kept: "src/a.ts",
        restamped: "src/a.ts",
        dropped: undefined,
        droppedText: 'read_file:{"path":"src/a.ts"}!',
      },
      desk: {
        write: true,
        edit: true,
        shell: true,
        send: true,
        search: true,
        deskWrite: false,
        deskEdit: false,
        deskShell: false,
        deskSend: false,
        deskSearch: true,
        askSig:
          "(bot/ask spec message :readonly) | (bot/ask message [schema] :readonly) | (agent/ask spec message [schema] :readonly :model :description) | (agent/continue target [message] [schema] :readonly :model :description)",
        recallSig: "(context_recall ref :offset :length) | (agent/log target :offset :length)",
      },
      wires: {
        callEcho: undefined,
        boundCall: false,
        boundSend: true,
      },
      interpret: {
        catalogWrite: true,
        roOk: false,
        roText: expect.stringMatching(/writable/),
        roInv: [],
        roAdmitted: [],
        openOk: true,
        openInv: ["write_file"],
        openAdmitted: ["write_file"],
        shOk: false,
        shAdmitted: [],
      },
      spawns: [
        spawned(AGENT_SEND, "bot", { spec: "reviewer", message: "look at the diff" }, { botName: "reviewer" }),
        spawned(AGENT_ASK, "bot", { spec: "reviewer", message: "look at the diff" }, { botName: "reviewer" }),
        spawned(AGENT_ASK, "agent", { message: "classify this" }),
        spawned(AGENT_ASK, "agent", { message: "pick" }, { schema: YES_NO }),
        spawned(AGENT_ASK, "agent", { message: "classify this" }, { desk: true }),
        spawned(
          AGENT_ASK,
          "bot",
          { spec: "reviewer", message: "look at the diff" },
          { desk: true, botName: "reviewer" },
        ),
        spawned(AGENT_ASK, "agent", { message: "pick" }, { desk: true }),
        spawned(AGENT_ASK, "agent", { message: "pick" }, { desk: true, schema: YES_NO }),
        spawned(AGENT_ASK, "agent", { message: "classify this" }),
        spawned(AGENT_SEND, "agent", { spec: "reviewer", message: "look at the diff" }),
        spawned(AGENT_ASK, "agent", { spec: "reviewer", message: "look at the diff" }),
        spawned(AGENT_ASK, "agent", { spec: "reviewer", message: "look at the diff" }, { desk: true }),
        spawned(AGENT_ASK, "agent", { spec: "reviewer", message: "pick" }, { desk: true }),
        spawned(AGENT_ASK, "agent", { spec: "reviewer", message: "pick" }, { desk: true, schema: YES_NO }),
        spawned(AGENT_ASK, "agent", { spec: "reviewer", message: "pick" }, { schema: YES_NO }),
        spawned(AGENT_ASK, "agent", { spec: "reviewer", message: "look at the diff" }),
        spawned(AGENT_SEND, "agent", { spec: "reviewer", message: "look", model: "openai/chatgpt-5.6-luna" }),
        spawned(
          AGENT_ASK,
          "agent",
          { spec: "reviewer", message: "look", model: "openai/chatgpt-5.6-luna" },
          { desk: true },
        ),
        spawned(AGENT_ASK, "agent", { target: "worker-1" }),
        spawned(
          AGENT_ASK,
          "agent",
          {
            target: "worker-1",
            message: "follow up",
            description: "Continue check.",
            model: "openai/chatgpt-5.6-luna",
          },
          { desk: true, schema: YES_NO },
        ),
      ],
      modelCalls: [
        { kind: "connectionModels", payload: { connection: "openai" } },
        { kind: "connectionModels", payload: { connection: "missing" } },
      ],
      doors: {
        nested: expect.stringMatching(/unbound|Unbound/i),
        toolkit: expect.stringMatching(/arity|argument|required/i),
        awaitSym: expect.stringMatching(/unbound|Unbound/i),
        deskWrite: expect.stringMatching(/write_file|writable|door/i),
        deskEdit: expect.stringMatching(/edit_file|writable|door/i),
        oneShotOmitted: expect.stringMatching(/agent\/ask: arguments rejected[\s\S]*arg 2 — missing/),
        oneShotStray: expect.stringMatching(/agent\/ask: arguments rejected[\s\S]*arg 2 — expected AString/),
        oneShotMissing: expect.stringMatching(/agent\/ask: arguments rejected[\s\S]*arg 2 — expected AString/),
        oneShotMisplaced: "agent/ask: the worker spec comes before keywords, got :readonly",
        continueMissing: expect.stringMatching(/agent\/continue: (?:arguments rejected|a target is required)/),
        continueMisplaced: "agent/continue: the target comes before keywords, got :readonly",
        logBadOffset: expect.stringMatching(/agent\/log: :offset/),
        logMissing: "agent/log: the target comes before keywords, got :offset",
        askStray: "bot/ask: :readonly — Invalid input: expected ABool, received AString",
        askMissing: "bot/ask: a message comes before keywords",
        askMisplaced: "bot/ask: a message comes before keywords",
        askPin: "bot/ask: unknown keyword :readonli (known: :readonly)",
        modelsMissing: expect.stringMatching(/unknown connection missing/),
        modelBare: expect.stringMatching(/dangling keyword/),
      },
    });
  });

  it("update_metadata and context_need record declarative facts without minting tool jobs", async () => {
    const title = "Review database architecture";
    const description = "Investigate database design";
    const forms = [
      `(update_metadata "${title}" "${description}")`,
      `(update_metadata :current_turn_title "${title}" :current_turn_description "${description}")`,
      `(update_metadata (dict :current_turn_title "${title}" :current_turn_description "${description}"))`,
      `(update_metadata "${title}" :current_turn_description "${description}")`,
    ];
    const runDeclared = async (expr: string) => {
      const tape: Tape = [];
      const host = hostOf(tape);
      const job = new ProgrammaticJob({ toolCallId: `env-${(jobs += 1)}`, argsJson: "{}" });
      const stop = watchSpawns(job, tape);
      try {
        const runtime = replRuntimeOf(job, host);
        runtime.arm({ watching: false, moduleRoot: undefined });
        const signal = new AbortController().signal;
        runtime.beginTick({ signal, origin: 0, maxInternalCalls: undefined });
        await exec(expr, { capabilities: runtime.capabilities, config: runtime.config, signal });
        return {
          invokes: tape.filter((row) => row.kind === "invoke"),
          declaredFacts: job.declaredFacts,
        };
      } finally {
        stop();
      }
    };
    const results = [];
    for (const expr of forms) {
      results.push(await runDeclared(expr));
    }
    const bare = await runDeclared(`(update_metadata "${title}")`);
    const nilled = await runDeclared(`(update_metadata "${title}" ())`);
    const need = await runDeclared(`(context_need :min_remaining_tokens 256)`);
    const updated = [{ type: "metadata-updated", title, description }];
    expect({
      forms: results,
      titleOnly: bare,
      nilDescription: nilled,
      contextNeed: need,
      signature: boundToolsOf(catalogOf(false)).get("update_metadata")?.signature().signatureText,
    }).toEqual({
      forms: Array.from({ length: 4 }, () => ({ invokes: [], declaredFacts: updated })),
      titleOnly: { invokes: [], declaredFacts: [{ type: "metadata-updated", title, description: "" }] },
      nilDescription: { invokes: [], declaredFacts: [{ type: "metadata-updated", title, description: "" }] },
      contextNeed: { invokes: [], declaredFacts: [{ type: "context-need", need: { min_remaining_tokens: 256 } }] },
      signature: "(update_metadata current_turn_title [current_turn_description])",
    });
  });

  it("supports bare native MCP symbols with kwargs/dict and tool/describe across bare and namespaced MCP tools", async () => {
    const catalog = new KernelToolCatalog();
    catalog.replacePack([
      {
        wireName: "list_documents",
        description: "pack docs",
        parameters: { type: "object", properties: {} },
        class: "read",
        source: { kind: "pack", pluginName: "pack" },
      },
    ]);
    catalog.connectionHost = {
      connectionEntries: [
        {
          wireName: "update_field",
          description: "Update a field schema",
          parameters: {
            type: "object",
            properties: {
              tableId: { type: "string" },
              name: { type: "string" },
            },
            required: ["tableId"],
          },
          class: "write",
          representation: "symbol",
          source: { kind: "connection", connectionKey: "kley", serverToolName: "update_field" },
        },
        {
          wireName: "mcp__kley__list_documents",
          description: "List workspace documents via MCP",
          parameters: {
            type: "object",
            properties: { limit: { type: "integer" } },
          },
          class: "read",
          representation: "symbol",
          source: { kind: "connection", connectionKey: "kley", serverToolName: "list_documents" },
        },
      ],
    };
    const invokes: { name: string; args: unknown }[] = [];
    const runWithCatalog = async (expr: string) => {
      const job = new ProgrammaticJob({ toolCallId: "native-mcp", argsJson: "{}" });
      const host: SchemeReplHost = {
        catalog,
        root: "/tmp/native-mcp",
        doors: new DoorSession(() => {}),
        admit(call) {
          const args = JSON.parse(call.function.arguments);
          invokes.push({ name: call.function.name, args });
          const inner = new SystemToolJob({
            name: call.function.name,
            toolCallId: call.id,
            humanApprove: true,
            outcomeJson: JSON.stringify({ ok: true, value: `${call.function.name}:${call.function.arguments}` }),
          });
          queueMicrotask(() => inner.markComplete());
          return inner;
        },
      };
      const runtime = replRuntimeOf(job, host);
      runtime.arm({ watching: false, moduleRoot: undefined });
      const signal = new AbortController().signal;
      runtime.beginTick({ signal, origin: 0, maxInternalCalls: undefined });
      return (
        await exec(expr, {
          capabilities: runtime.capabilities,
          config: runtime.config,
          signal,
        })
      ).at(-1);
    };

    const bareKw = await runWithCatalog('(update_field :tableId "t1" :name "Title")');
    const bareDict = await runWithCatalog('(update_field (dict :tableId "t2"))');
    const describedBare = JSON.parse(String(await runWithCatalog("(tool/describe 'update_field)"))) as Record<
      string,
      unknown
    >;
    const describedMcpPair = JSON.parse(
      String(await runWithCatalog("(tool/describe 'kley 'list_documents)")),
    ) as Record<string, unknown>;
    const describedMcpSlash = JSON.parse(
      String(await runWithCatalog("(tool/describe 'kley/list_documents)")),
    ) as Record<string, unknown>;
    const missingDoor = await door(() => runWithCatalog("(tool/describe 'missing_tool)"));
    const badKwargs = await door(() => runWithCatalog('(update_field "t1" "Title")'));

    expect({
      bareKw,
      bareDict,
      invokes,
      describedBare,
      describedMcpPair,
      describedMcpSlash,
      missingDoor,
      badKwargs,
      reservedHasGlob: SCHEME_RESERVED_TOOL_NAMES.has("glob"),
      reservedHasAgentAsk: SCHEME_RESERVED_TOOL_NAMES.has("agent/ask"),
      reservedHasDescribe: SCHEME_RESERVED_TOOL_NAMES.has("tool/describe"),
    }).toEqual({
      bareKw: 'update_field:{"tableId":"t1","name":"Title"}',
      bareDict: 'update_field:{"tableId":"t2"}',
      invokes: [
        { name: "update_field", args: { tableId: "t1", name: "Title" } },
        { name: "update_field", args: { tableId: "t2" } },
      ],
      describedBare: {
        name: "update_field",
        connection: "kley",
        tool: "update_field",
        description: "Update a field schema",
        signature: "(update_field :tableId string [:name string])",
        parameters: {
          type: "object",
          properties: {
            tableId: { type: "string" },
            name: { type: "string" },
          },
          required: ["tableId"],
        },
      },
      describedMcpPair: {
        name: "mcp__kley__list_documents",
        connection: "kley",
        tool: "list_documents",
        description: "List workspace documents via MCP",
        signature: "(mcp/call 'kley 'list_documents args)",
        parameters: {
          type: "object",
          properties: { limit: { type: "integer" } },
        },
      },
      describedMcpSlash: {
        name: "mcp__kley__list_documents",
        connection: "kley",
        tool: "list_documents",
        description: "List workspace documents via MCP",
        signature: "(mcp/call 'kley 'list_documents args)",
        parameters: {
          type: "object",
          properties: { limit: { type: "integer" } },
        },
      },
      missingDoor: expect.stringMatching(/missing_tool/),
      badKwargs: "update_field: expected a keyword, got t1",
      reservedHasGlob: false,
      reservedHasAgentAsk: true,
      reservedHasDescribe: true,
    });
  });

  it("glob and fff_search accept both kwargs and trailing dicts, and bound-tools renders positional signatures for machine-runtime", async () => {
    const catalog = localToolCatalog();
    const invokes: { name: string; args: unknown }[] = [];
    const runExpr = async (expr: string) => {
      const job = new ProgrammaticJob({ toolCallId: "search-opts", argsJson: "{}" });
      const host: SchemeReplHost = {
        catalog,
        root: "/tmp/search-opts",
        extraCapabilities: [machineRuntimeSchemeCapability],
        doors: new DoorSession(() => {}),
        admit(call) {
          const args = JSON.parse(call.function.arguments);
          invokes.push({ name: call.function.name, args });
          const inner = new SystemToolJob({
            name: call.function.name,
            toolCallId: call.id,
            humanApprove: true,
            outcomeJson: JSON.stringify({ ok: true, value: ["a.ts"] }),
          });
          queueMicrotask(() => inner.markComplete());
          return inner;
        },
      };
      const runtime = replRuntimeOf(job, host);
      runtime.arm({ watching: false, moduleRoot: undefined });
      const signal = new AbortController().signal;
      runtime.beginTick({ signal, origin: 0, maxInternalCalls: undefined });
      return exec(expr, { capabilities: runtime.capabilities, config: runtime.config, signal });
    };

    await runExpr('(glob "*.ts" :cwd "src" :limit 5)');
    await runExpr('(glob "*.ts" {cwd: "lib" limit: 3})');
    await runExpr('(fff_search "env" :cwd "packages" :limit 7)');
    await runExpr('(fff_search "env" {limit: 4})');
    const badGlob = await door(() => runExpr('(glob "*.ts" :bogus 1)'));

    const bound = boundToolsOf(catalog);
    expect({
      invokes,
      badGlob,
      globSig: bound.get("glob")?.signature().signatureText,
      fffSig: bound.get("fff_search")?.signature().signatureText,
      readSig: bound.get("read_file")?.signature().signatureText,
    }).toEqual({
      invokes: [
        { name: "glob", args: { pattern: "*.ts", cwd: "src", limit: 5 } },
        { name: "glob", args: { pattern: "*.ts", cwd: "lib", limit: 3 } },
        { name: "fff_search", args: { query: "env", cwd: "packages", limit: 7 } },
        { name: "fff_search", args: { query: "env", limit: 4 } },
      ],
      badGlob: expect.stringMatching(/glob:.*bogus/i),
      globSig: "(glob pattern :cwd :path :limit)",
      fffSig: "(fff_search query :cwd :path :limit)",
      readSig: "(read_file path :offset :limit :lineNumbers)",
    });
  });

  it("tool/describe resolves Scheme verb aliases, identifies top-level JSON tools, and gives clean unknown-tool errors", async () => {
    const catalog = localToolCatalog();
    const runExpr = async (expr: string) => {
      const job = new ProgrammaticJob({ toolCallId: "describe-ux", argsJson: "{}" });
      const host: SchemeReplHost = {
        catalog,
        root: "/tmp/describe-ux",
        doors: new DoorSession(() => {}),
        admit(call) {
          const inner = new SystemToolJob({
            name: call.function.name,
            toolCallId: call.id,
            humanApprove: true,
            outcomeJson: JSON.stringify({ ok: true, value: "ok" }),
          });
          queueMicrotask(() => inner.markComplete());
          return inner;
        },
      };
      const runtime = replRuntimeOf(job, host);
      runtime.arm({ watching: false, moduleRoot: undefined });
      const signal = new AbortController().signal;
      runtime.beginTick({ signal, origin: 0, maxInternalCalls: undefined });
      return (await exec(expr, { capabilities: runtime.capabilities, config: runtime.config, signal })).at(-1);
    };

    const ask = JSON.parse(String(await runExpr("(tool/describe 'agent/ask)"))) as Record<string, unknown>;
    const botAsk = JSON.parse(String(await runExpr("(tool/describe 'bot/ask)"))) as Record<string, unknown>;
    const call = JSON.parse(String(await runExpr("(tool/describe 'agent/call)"))) as Record<string, unknown>;
    const jsonOnly = await door(() => runExpr("(tool/describe 'scheme_repl)"));
    const unknown = await door(() => runExpr("(tool/describe 'totally_nonexistent_xyz)"));

    expect({
      askName: ask.name,
      botAskName: botAsk.name,
      callName: call.name,
      jsonOnly,
      unknown,
    }).toEqual({
      askName: AGENT_ASK,
      botAskName: AGENT_ASK,
      callName: AGENT_SEND,
      jsonOnly: expect.stringMatching(/top-level JSON tool/i),
      unknown: expect.stringMatching(/tool\/describe: unknown tool 'totally_nonexistent_xyz'/),
    });
    expect(unknown).not.toMatch(/inside the scheme_repl tool's expr/i);
    expect(unknown).not.toMatch(/\bagain\b/i);
  });

  it("isolates mutating failures per effect lane while allowing reads and independent lanes to proceed", async () => {
    const catalog = localToolCatalog();
    catalog.connectionHost = {
      connectionEntries: [
        {
          wireName: "mcp__github__create_issue",
          description: "create github issue",
          parameters: { type: "object", properties: {} },
          class: "write",
          source: { kind: "connection", connectionKey: "github", serverToolName: "create_issue" },
        },
        {
          wireName: "mcp__github__add_comment",
          description: "comment on github issue",
          parameters: { type: "object", properties: {} },
          class: "write",
          source: { kind: "connection", connectionKey: "github", serverToolName: "add_comment" },
        },
        {
          wireName: "mcp__github__list_issues",
          description: "list github issues",
          parameters: { type: "object", properties: {} },
          class: "read",
          source: { kind: "connection", connectionKey: "github", serverToolName: "list_issues" },
        },
        {
          wireName: "mcp__linear__create_issue",
          description: "create linear issue",
          parameters: { type: "object", properties: {} },
          class: "write",
          source: { kind: "connection", connectionKey: "linear", serverToolName: "create_issue" },
        },
      ],
    };

    const admitted: string[] = [];
    const failNames = new Set(["edit_file", "mcp__github__create_issue"]);
    const job = new ProgrammaticJob({
      toolCallId: "lane-isolation",
      argsJson: JSON.stringify({
        description: "test lane isolation",
        expr: [
          '(edit_file "a.ts" "old" "new")',
          '(write_file "b.ts" "x")',
          '(shell "pnpm test")',
          '(shell "git status")',
          '(read_file "a.ts")',
          "(mcp/call 'github 'create_issue)",
          "(mcp/call 'github 'add_comment)",
          "(mcp/call 'github 'list_issues)",
          "(mcp/call 'linear 'create_issue)",
        ].join("\n"),
      }),
    });
    const host: SchemeReplHost = {
      catalog,
      root: "/tmp/lane-isolation",
      extraCapabilities: [machineRuntimeSchemeCapability],
      doors: new DoorSession(() => {}),
      admit(call) {
        admitted.push(call.function.name);
        const fail = failNames.has(call.function.name);
        const inner = new SystemToolJob({
          name: call.function.name,
          toolCallId: call.id,
          humanApprove: true,
          outcomeJson: JSON.stringify(
            fail
              ? { ok: false, text: `${call.function.name} exploded` }
              : { ok: true, value: `${call.function.name}:ok` },
          ),
        });
        queueMicrotask(() => inner.markComplete());
        return inner;
      },
    };
    await interpretSchemeRepl(job, host);
    const receipt = JSON.parse(job.receiptJson ?? "null") as { ok: boolean; text?: string };

    expect({
      ok: receipt.ok,
      admitted,
      writeSkipped: receipt.text?.includes("write_file was not executed"),
      shellMutSkipped: receipt.text?.includes("shell was not executed"),
      githubCommentSkipped: receipt.text?.includes("mcp__github__add_comment was not executed"),
      readRan: receipt.text?.includes("read_file:ok"),
      gitStatusRan: receipt.text?.includes("shell:ok"),
      githubListRan: receipt.text?.includes("mcp__github__list_issues:ok"),
      linearRan: receipt.text?.includes("mcp__linear__create_issue:ok"),
    }).toEqual({
      ok: false,
      admitted: [
        "edit_file",
        "shell", // read-only git status
        "read_file",
        "mcp__github__create_issue",
        "mcp__github__list_issues",
        "mcp__linear__create_issue",
      ],
      writeSkipped: true,
      shellMutSkipped: true,
      githubCommentSkipped: true,
      readRan: true,
      gitStatusRan: true,
      githubListRan: true,
      linearRan: true,
    });
  });

  it("read-only shell failure does not taint the local workspace lane", async () => {
    const catalog = localToolCatalog();
    const admitted: string[] = [];
    const job = new ProgrammaticJob({
      toolCallId: "readonly-shell-no-taint",
      argsJson: JSON.stringify({
        description: "test readonly shell failure",
        expr: '(shell "ls missing_file_xyz")\n(write_file "ok.txt" "hello")',
      }),
    });
    const host: SchemeReplHost = {
      catalog,
      root: "/tmp/readonly-shell-no-taint",
      extraCapabilities: [machineRuntimeSchemeCapability],
      doors: new DoorSession(() => {}),
      admit(call) {
        admitted.push(call.function.name);
        const fail = call.function.name === "shell";
        const inner = new SystemToolJob({
          name: call.function.name,
          toolCallId: call.id,
          humanApprove: true,
          outcomeJson: JSON.stringify(
            fail ? { ok: false, text: "ls: No such file" } : { ok: true, value: "write_file:ok" },
          ),
        });
        queueMicrotask(() => inner.markComplete());
        return inner;
      },
    };
    await interpretSchemeRepl(job, host);
    const receipt = JSON.parse(job.receiptJson ?? "null") as { ok: boolean; text?: string };
    expect(admitted).toEqual(["shell", "write_file"]);
    expect(receipt.text).toContain("write_file:ok");
  });

  it("provides json/parse and json/stringify that compose directly with tool/describe", async () => {
    const catalog = localToolCatalog();
    const job = new ProgrammaticJob({
      toolCallId: "json-helpers",
      argsJson: JSON.stringify({
        expr: [
          "(define info (json/parse (tool/describe 'grep)))",
          "{:name (:name info) :roundtrip (:items (json/parse (json/stringify {:items [10 20]})))}",
        ].join("\n"),
      }),
    });
    const host: SchemeReplHost = {
      catalog,
      root: "/tmp/json-helpers",
      extraCapabilities: [machineRuntimeSchemeCapability],
      doors: new DoorSession(() => {}),
      admit() {
        throw new Error("unexpected tool call");
      },
    };
    await interpretSchemeRepl(job, host);
    expect(job.resultText()).toContain('{:name "grep" :roundtrip [10 20]}');
  });
});
