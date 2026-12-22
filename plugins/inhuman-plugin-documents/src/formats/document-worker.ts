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

function isPooledInit(data: unknown): boolean {
  return typeof data === "object" && data !== null && "pooled" in data && (data as { pooled: unknown }).pooled === true;
}

if (parentPort !== null) {
  const port = parentPort;
  if (isPooledInit(workerData)) {
    port.on("message", (envelope: unknown) => {
      if (typeof envelope !== "object" || envelope === null || !("id" in envelope) || !("job" in envelope)) return;
      const { id, job } = envelope as { id: number; job: unknown };
      void runDocumentWorker(job).then((output) => port.postMessage({ id, output }));
    });
  } else {
    void runDocumentWorker(workerData).then((output) => port.postMessage(output));
  }
}
