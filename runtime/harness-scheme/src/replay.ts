/**
 * Rebuild one program's trace from the children on the job. The daemon does
 * not serve a graph: the same verbs run here, and a crossing reads the child
 * it stamped instead of admitting a new one.
 */
import { EnvCapability, type SymbolDeclaration } from "@here.build/arrival";
import type { EvalTrace } from "@here.build/arrival/provenance";
import { AString } from "@here.build/arrival/reflect-internals";
import { ProgrammaticJob, SCHEME_WATCH_TOOL_NAME } from "@inhuman.tools/harness-model";
import { replayEvaluation } from "@inhuman.tools/scheme-program";
import type { BoundTool } from "@inhuman.tools/substrate/bound-tool";
import { DoorSession } from "@inhuman.tools/substrate/doors";

import { argsOf, call, programHostOf, replConfiguration, restKwargs, stringOf, type SchemeReplHost } from "./env.js";
import { filePathExtension, stampFilePath } from "./file-path.js";
import { watchHost } from "./watch/index.js";

const REPLAY_POSITIONAL_VERBS: ReadonlyArray<readonly [name: string, positionals: readonly string[]]> = [
  ["list_dir", ["path"]],
  ["grep", ["pattern"]],
  ["glob", ["pattern"]],
  ["fff_search", ["query"]],
  ["write_file", ["path", "content"]],
  ["edit_file", ["path", "old_string", "new_string"]],
  ["shell", ["command"]],
  ["web_search", ["query"]],
  ["web_extract", ["url"]],
];

const replayPluginVerbsCapability = EnvCapability.define("harness/replay-plugin-verbs", {
  configuration: replConfiguration,
  extensions: [filePathExtension],
  symbols: (symbol, sz) => {
    const verbs: Record<string, SymbolDeclaration> = {
      read_file: symbol.native`read_file: replayed plugin tool`(
        {
          input: [sz.string],
          inputRest: { offset: sz.integer.optional(), limit: sz.integer.optional(), lineNumbers: sz.boolean.optional() },
          output: [sz.string],
          requiresConfig: ["host"],
        },
        async function (path, ...rest: unknown[]) {
          const pathText = stringOf(path);
          const raw = await call(this, "read_file", argsOf({ path: pathText, ...restKwargs(rest, "read_file") }));
          return stampFilePath(new AString(typeof raw === "string" ? raw : String(raw ?? "")), pathText);
        },
      ),
    };
    for (const [name, positionals] of REPLAY_POSITIONAL_VERBS) {
      verbs[name] = symbol.rosetta`${name}: replayed plugin tool`(
        {
          input: positionals.map(() => sz.string),
          inputRest: sz.dynamic,
          output: [sz.dynamic],
          requiresConfig: ["host"],
        },
        function (...args: unknown[]) {
          const record: Record<string, unknown> = {};
          for (let i = 0; i < positionals.length; i += 1) {
            record[positionals[i]!] = args[i];
          }
          const rest = args.slice(positionals.length);
          const kw = rest.length > 0 ? restKwargs(rest, name) : {};
          return call(this, name, argsOf({ ...record, ...kw }));
        },
      );
    }
    return verbs;
  },
});

function toolsFrom(job: ProgrammaticJob): Map<string, BoundTool> {
  const tools = new Map<string, BoundTool>();
  for (const name of Object.keys(job.boundTools)) {
    if (name === "") continue;
    tools.set(name, {
      qualifiedName: name,
      slug: "",
      tool: name,
      signature: () => ({ params: [], signatureText: name }),
    });
  }
  return tools;
}

export async function replayScheme(
  job: ProgrammaticJob,
  trace: EvalTrace,
  signal: AbortSignal,
  extraCapabilities?: readonly EnvCapability[],
): Promise<void> {
  const source = job.args?.source;
  const host: SchemeReplHost = {
    replayOnly: true,
    replayTools: toolsFrom(job),
    root: "",
    doors: new DoorSession(() => {}),
    signal,
    evalProgram: typeof source === "string",
    extraCapabilities: extraCapabilities ?? [replayPluginVerbsCapability],
    admit() {
      throw new Error("replay does not admit");
    },
    observe: (run) => run(trace),
  };
  const program = programHostOf(host);
  const watching = job.toolName === SCHEME_WATCH_TOOL_NAME ? watchHost(program) : program;
  await replayEvaluation(job, watching, trace);
}
