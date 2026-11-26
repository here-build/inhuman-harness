/**
 * Shell completion for `--resume` / `--session`. Live kernel only — never `ensure()`.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

import { occupiedSessionIds } from "@inhuman.tools/harness-model";
import { Client } from "@inhuman.tools/harness-sdk";
import { Command, Option } from "clipanion";
import { makeValidator } from "typanion";

import { KernelCommand, type ShellContext } from "./context.js";
import { readLaneSnapshot } from "./lanes.js";
import {
  formatResumeCompletion,
  listResumeCompletions,
  resumeCompletionsFromRows,
  type ResumeOverview,
} from "./resume-complete.js";

/** Tab-complete must not wait sdk defaults or hang the shell. */
const COMPLETE_SYNC_MS = 400;
const COMPLETE_AWARENESS_MS = 200;
const COMPLETE_SESSION_LIMIT = 100;

const isShell = makeValidator({
  test: (value, state): value is "zsh" | "bash" | "fish" => {
    if (value === "zsh" || value === "bash" || value === "fish") return true;
    state?.errors?.push(`Expected one of "zsh", "bash", or "fish" (got ${JSON.stringify(value)})`);
    return false;
  },
});

export class CompletionCommand extends Command<ShellContext> {
  static paths = [["completion"]];
  static usage = Command.Usage({
    description: "print a shell completion script",
    details:
      'Eval from the shell rc: `eval "$(inhuman completion zsh)"`. Completing `--resume` does not start the daemon.',
    examples: [
      ["zsh", 'eval "$(inhuman completion zsh)"'],
      ["bash", 'eval "$(inhuman completion bash)"'],
      ["fish", "inhuman completion fish | source"],
    ],
  });

  shell = Option.String({ required: true, validator: isShell, name: "shell" });

  async execute(): Promise<number> {
    this.context.stdout.write(scriptFor(this.shell));
    return 0;
  }
}

type KernelSessionGlance = Omit<ResumeOverview, "lastMessageAt"> & {
  readonly lastMessageAt?: number | null;
};

export function resumeCompletionsFromGlances(args: {
  readonly glances: Record<string, KernelSessionGlance | null | undefined>;
  readonly occupied: ReadonlySet<string>;
  readonly prefix?: string;
}) {
  const sessions: Record<string, ResumeOverview> = {};
  for (const [id, glance] of Object.entries(args.glances)) {
    if (glance == null) continue;
    sessions[id] = {
      title: glance.title,
      lastMessageAt: glance.lastMessageAt ?? 0,
      recipeScope: glance.recipeScope,
      oneShot: glance.oneShot,
    };
  }
  return listResumeCompletions({
    sessions,
    occupied: args.occupied,
    prefix: args.prefix,
  });
}

export class CompleteCommand extends KernelCommand {
  static paths = [["complete"]];
  static usage = Command.Usage({
    description: "print --resume candidates (id<TAB>title · used|orphaned)",
  });

  query = Option.String({ required: false, name: "query" });

  async execute(): Promise<number> {
    const blocked = this.rejectUnsupportedAgentFlags("inhuman complete");
    if (blocked !== undefined) return blocked;
    const kernel = this.kernelPath();
    const socket = join(kernel, "daemon.sock");
    if (!existsSync(socket)) return 0;
    try {
      await using handle = await Client.kernel(kernel, {
        reconnect: false,
        syncTimeoutMs: COMPLETE_SYNC_MS,
        awarenessWaitMs: COMPLETE_AWARENESS_MS,
      });
      const sessionRows = await readLaneSnapshot(
        handle,
        "recent_sessions",
        { limit: COMPLETE_SESSION_LIMIT },
        COMPLETE_SYNC_MS,
      );
      const rows = resumeCompletionsFromRows({
        rows: sessionRows,
        occupied: occupiedSessionIds(handle.doc.awareness),
        prefix: this.query,
      });
      for (const row of rows) this.context.stdout.write(`${formatResumeCompletion(row)}\n`);
      return 0;
    } catch {
      return 0;
    }
  }
}

function scriptFor(shell: "zsh" | "bash" | "fish"): string {
  if (shell === "zsh") {
    return `#compdef inhuman
_inhuman_sessions() {
  local -a sessions
  local id desc
  while IFS=$'\\t' read -r id desc; do
    [[ -n $id ]] || continue
    sessions+=("\${id}:\${desc}")
  done < <(inhuman complete -- "\${words[CURRENT]}" 2>/dev/null)
  _describe -t sessions 'session' sessions
}
_inhuman() {
  if [[ \${words[CURRENT-1]} == --resume || \${words[CURRENT-1]} == --session ]]; then
    _inhuman_sessions
    return
  fi
  _arguments \\
    '--kernel[system folder]:path:_directories' \\
    '--resume[session id]:session:_inhuman_sessions' \\
    '--session[session id]:session:_inhuman_sessions' \\
    '--connection[completion connection id]:connection:' \\
    '--model[model id]:model:' \\
    '(--continue -c)'{--continue,-c}'[restore this tab last session]' \\
    '--restart-daemon[stop a live daemon before attach]' \\
    '1:command:(start web login logout remote mcp daemon blobs install uninstall eval completion complete help)'
}
compdef _inhuman inhuman
`;
  }
  if (shell === "bash") {
    return `_inhuman() {
  local cur prev
  COMPREPLY=()
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [[ $prev == --resume || $prev == --session ]]; then
    local ids
    ids=$(inhuman complete -- "$cur" 2>/dev/null | cut -f1)
    COMPREPLY=($(compgen -W "$ids" -- "$cur"))
    return
  fi
  COMPREPLY=($(compgen -W "start web login logout remote mcp daemon blobs install uninstall eval completion complete help --resume --session --continue --connection --model --kernel --restart-daemon" -- "$cur"))
}
complete -F _inhuman inhuman
`;
  }
  return `complete -c inhuman -l resume -r -f -a '(inhuman complete -- (commandline -ct) 2>/dev/null)'
complete -c inhuman -l session -r -f -a '(inhuman complete -- (commandline -ct) 2>/dev/null)'
complete -c inhuman -l continue -s c
complete -c inhuman -l connection -r
complete -c inhuman -l model -r
complete -c inhuman -l kernel -r
complete -c inhuman -l restart-daemon
complete -c inhuman -n '__fish_use_subcommand' -a 'start web login logout remote mcp daemon blobs install uninstall eval completion complete help'
`;
}
