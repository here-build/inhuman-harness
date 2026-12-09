import { registerHooks } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

import type { DocumentParseResult } from "./document.js";

if (import.meta.url.endsWith(".ts")) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL?.endsWith(".ts")) {
        return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
}

const { parseDocumentInProcess, WorkerDocumentJobSchema } = await import("./document.js");

export async function runDocumentWorker(job: unknown): Promise<DocumentParseResult> {
  const parsed = WorkerDocumentJobSchema.safeParse(job);
  if (!parsed.success) {
    return {
      parsed: "broken",
      text: null,
      reason: "задание разбора не разобрано",
      digest: {
        version: 1,
        kind: "other",
        status: "broken",
        parsed: "broken",
        error: "задание разбора не разобрано",
        fullText: "",
      },
    };
  }
  return parseDocumentInProcess(parsed.data);
}

if (parentPort !== null) {
  const port = parentPort;
  void runDocumentWorker(workerData).then((output) => port.postMessage(output));
}
