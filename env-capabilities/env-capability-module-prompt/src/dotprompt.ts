/**
 * Render both prompt hosts call, and the prelude/resolver they install.
 * `dotprompt/parse` is `dotpromptCapability`.
 */
import { type CallCtx, parse, type SchemeValue, toJS } from "@here.build/arrival";
import { getCapabilityResources } from "@here.build/arrival/host-internals";
import { theVoid } from "@here.build/arrival/reflect-internals";
import {
  arrivalLoaderCapability,
  contentsToText,
  type ExtensionHandler,
  type Loader,
} from "@here.build/arrival-modules";
import { compileTemplate, runCompiledTemplate } from "@here.build/arrival-modules/handlebars";
import { isPlainRecord, type ParsedPrompt, reasoningEffortSchema } from "@inhuman.tools/env-capability-dotprompt";
import { invariant } from "@inhuman.tools/error-with-invariant";
import { type PromptMessageRole } from "@inhuman.tools/harness-model/session";
import { z } from "zod";

import { RenderedPrompt } from "./bundle.js";

const promptMeta = z.object({
  model: z.string().optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
});

export function renderPrompt(spec: ParsedPrompt, args: readonly unknown[]): RenderedPrompt {
  let pairs = args;
  let positional: unknown;
  if (pairs.length > 0) {
    const head = String(pairs[0]);
    if (!(head.startsWith(":") || head.startsWith("':"))) {
      positional = pairs[0];
      pairs = pairs.slice(1);
    }
  }
  const folded: Record<string, unknown> = {};
  if (pairs.length > 0) {
    invariant(pairs.length % 2 === 0, "kwargs: needs an even number of trailing args (alternating :key value pairs)");
    for (let i = 0; i < pairs.length; i += 2) {
      folded[String(pairs[i]).replace(/^'?:/, "")] = toJS(pairs[i + 1] as SchemeValue);
    }
  }
  let inputs: Record<string, unknown> | undefined;
  let meta: z.infer<typeof promptMeta> | undefined;
  if (positional !== undefined) {
    const value = toJS(positional as SchemeValue);
    if (isPlainRecord(value) && Object.keys(folded).length === 0) {
      const metaRaw = isPlainRecord(value.meta) ? value.meta : {};
      const { meta: _meta, key: _key, ...rest } = value;
      inputs = rest;
      meta = promptMeta.parse(metaRaw);
    } else if (folded.evidence === undefined) {
      folded.evidence = value;
    }
  }
  if (inputs === undefined || meta === undefined) {
    const metaRaw = isPlainRecord(folded.meta) ? folded.meta : {};
    const { meta: _metaSlot, key: _keySlot, ...rest } = folded;
    inputs = rest;
    meta = promptMeta.parse(metaRaw);
  }
  const rendered = spec.sections.map((section): [PromptMessageRole, string] => [
    section.role,
    runCompiledTemplate(compileTemplate(section.source), [inputs]),
  ]);
  const model =
    [meta.model, spec.model].find(
      (candidate): candidate is string => typeof candidate === "string" && candidate !== "",
    ) ?? null;
  return new RenderedPrompt(
    model,
    meta.reasoningEffort ?? spec.reasoningEffort,
    spec.responseSchema,
    spec.faceName,
    spec.tools,
    spec.mode === "instruct" ? [["user", rendered.map(([, content]) => content).join("\n\n")]] : rendered,
  );
}

function quoteSchemeString(text: string): string {
  let out = '"';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    const code = text.codePointAt(i) ?? 0;
    switch (ch) {
      case "\\": {
        out += "\\\\";
        break;
      }
      case '"': {
        out += '\\"';
        break;
      }
      case "\n": {
        out += "\\n";
        break;
      }
      case "\r": {
        out += "\\r";
        break;
      }
      case "\t": {
        out += "\\t";
        break;
      }
      default:
        if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16)};`;
        else out += ch;
    }
  }
  return `${out}"`;
}

export const promptExtensionHandler: ExtensionHandler = {
  async resolve(contents, { path }) {
    const source = contentsToText(contents);
    const forms = await parse(
      `(let ((spec (dotprompt/parse ${quoteSchemeString(source)} ${quoteSchemeString(path)}))) (lambda args (dotprompt/run spec args)))`,
    );
    return { kind: "eval", forms };
  },
};

export function installPromptResolver(runCtx: CallCtx["runCtx"]): typeof theVoid {
  const loaderResources = getCapabilityResources(runCtx, arrivalLoaderCapability) as { loader?: Loader } | undefined;
  const orig = loaderResources?.loader;
  if (loaderResources != null && orig != null && !orig.resolvers.has(".prompt")) {
    const resolvers = new Map(orig.resolvers);
    resolvers.set(".prompt", promptExtensionHandler);
    loaderResources.loader = {
      resolve: (specifier, fromDir) => orig.resolve(specifier, fromDir),
      read: (path) => orig.read(path),
      resolvers,
    };
  }
  return theVoid;
}

/** Both prompt hosts install this prelude. Installs `.prompt` on this run's loader so `{ path }` reaches `dotprompt/parse`. */
export const promptPrelude = `(ext/prompt/install-resolver)`;
