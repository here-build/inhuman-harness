/**
 * Program host for `.prompt`. `dotprompt/run` parents an omitted-spec
 * AgentCallJob on the ProgrammaticJob and waits for the worker.
 */
import { EnvCapability } from "@here.build/arrival";
import { arrivalLoaderCapability } from "@here.build/arrival-modules";
import { dotpromptCapability, ParsedPrompt } from "@inhuman.tools/env-capability-dotprompt";
import { invariant } from "@inhuman.tools/error-with-invariant";
import {
  AgentCallJob,
  claimCrossing,
  crossingPending,
  crossingWindow,
  isReplaying,
  ProgrammaticJob,
  PromptMessage,
  takeCrossing,
} from "@inhuman.tools/harness-model/session";
import { when } from "mobx";
import { z } from "zod";

import { installPromptResolver, promptPrelude, renderPrompt } from "./dotprompt.js";

const AGENT_ASK = "agent__ask";

export const promptProgramCapability = EnvCapability.define("ext/prompt/program", {
  deps: [dotpromptCapability, arrivalLoaderCapability],
  configuration: {
    job: z.instanceof(ProgrammaticJob),
    connectionId: z.string().optional(),
    readonly: z.boolean().default(false),
  },
  symbols: (symbol, sz) => ({
    "ext/prompt/install-resolver":
      symbol.native`ext/prompt/install-resolver: registers .prompt loader handler on this run`(
        { input: [], output: [sz.schemeValue], preludeOnly: true },
        function () {
          return installPromptResolver(this.runCtx);
        },
      ),
    "dotprompt/run": symbol.rosetta`dotprompt/run: parents an omitted-spec AgentCallJob on the program and waits`(
      {
        input: [sz.box.pipe(z.instanceof(ParsedPrompt)), sz.list(sz.dynamic)],
        output: [sz.dynamic],
        provenance: "source",
        requiresConfig: ["job"],
      },
      async function (spec, args) {
        const job = this.configuration.job;
        const emission = this.runCtx.emission;
        const path = job.trackMatch && emission != null ? claimCrossing(emission, crossingWindow(this)) : "";
        if (path !== "" && emission != null) {
          let existing = takeCrossing(job, emission, path);
          if (existing == null && isReplaying(emission)) {
            if (!job.completed && !job.cancelled) {
              const joined = when(() => job.completed || job.cancelled || crossingPending(job, emission, path));
              try {
                await joined;
              } finally {
                joined.cancel();
              }
            }
            existing = takeCrossing(job, emission, path);
            invariant(existing != null, "replay: no recorded dotprompt/run");
          }
          if (existing != null) return await existing;
        }
        const bundle = renderPrompt(spec, args);
        const rawModel = bundle.model?.trim() ?? "";
        const connectionId = this.configuration.connectionId?.trim() ?? "";
        const resolvedModel =
          rawModel === ""
            ? ""
            : rawModel.includes("/") || connectionId === ""
              ? rawModel
              : `${connectionId}/${rawModel}`;
        const argsJson = resolvedModel === "" ? "{}" : JSON.stringify({ model: resolvedModel });
        return await job.registerJob(
          new AgentCallJob({
            toolCallId: `${job.toolCallId}:prompt:${job.children.length + 1}`,
            name: AGENT_ASK,
            argsJson,
            voidLegal: false,
            readonly: this.configuration.readonly === true,
            responseSchema: bundle.responseSchema,
            promptMessages: bundle.messages.map(([role, content]) => new PromptMessage({ role, content })),
            faceName: bundle.faceName.trim(),
            tools: bundle.tools ?? [],
            inheritCallerTools: bundle.tools === null,
            reasoningEffort: bundle.reasoningEffort,
            track: path !== "" ? path : undefined,
          }),
        );
      },
    ),
  }),
  prelude: promptPrelude,
});
