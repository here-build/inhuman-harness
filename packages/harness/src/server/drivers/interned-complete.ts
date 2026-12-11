/**
 * Session/research port: dispatch the round on its configured connection.
 * `KernelDaemon` has no `complete()`.
 */
import { INTENT_TRIGGER_QUESTIONS } from "@inhuman.tools/continuation";
import { invariant } from "@inhuman.tools/error-with-invariant";
import { ConnectionMiss } from "@inhuman.tools/expectations/driver";
import type { Orchestrator } from "@inhuman.tools/expectations/executor";
import {
  connectionSupports,
  type CapabilityConnection,
  type CompleteRequest,
  type CompleteResult,
} from "@inhuman.tools/harness-provider-sdk";
import { completeIntentDecision } from "@inhuman.tools/turn/runtime";

export async function internedComplete(orch: Orchestrator, req: CompleteRequest): Promise<CompleteResult> {
  if (!Object.hasOwn(orch.connections, req.connectionId)) {
    throw new ConnectionMiss("noconnect", `unknown connection ${req.connectionId}`);
  }
  invariant(req.round.document != null, "complete: round must be homed");
  const instance = (await orch.ensure(req.connectionId)) as CapabilityConnection;
  if (req.round.purpose === "intent-trigger" && typeof instance.decide === "function") {
    return completeIntentDecision(
      req,
      instance.decide.bind(instance),
      instance.decisionStateMaxChars?.(req.model, INTENT_TRIGGER_QUESTIONS),
    );
  }
  if (!connectionSupports(instance, "completion") || instance.complete == null) {
    throw new ConnectionMiss("noconnect", `connection ${req.connectionId} cannot complete`);
  }
  return instance.complete(req);
}
