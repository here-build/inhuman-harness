/**
 * Session/research port: dispatch completion & decision rounds on their configured connection.
 * `KernelDaemon` has no `complete()`.
 */
import { invariant } from "@inhuman.tools/harness-commons";
import { ConnectionMiss } from "@inhuman.tools/harness-model/expectations/driver";
import type { Orchestrator } from "@inhuman.tools/harness-model/expectations/executor";
import { PromptMessage } from "@inhuman.tools/harness-model";
import {
  buildDecideChoicePrompt,
  buildDecideYesnoPrompt,
  clipDecisionState,
  connectionSupports,
  decideChoiceQuestion,
  decideChoiceResponseSchema,
  decideYesnoQuestion,
  decideYesnoResponseSchema,
  extractDecideChoiceResult,
  extractDecideYesnoResult,
  parseDecideChoiceJson,
  parseDecideYesnoJson,
  type CapabilityConnection,
  type CompleteRequest,
  type CompleteResult,
  type DecideChoiceRequest,
  type DecideChoiceResult,
  type DecideYesnoRequest,
  type DecideYesnoResult,
} from "@inhuman.tools/turn/provider-sdk";
import { runInAction } from "mobx";

export async function internedComplete(orch: Orchestrator, req: CompleteRequest): Promise<CompleteResult> {
  if (!Object.hasOwn(orch.connections, req.connectionId)) {
    throw new ConnectionMiss("noconnect", `unknown connection ${req.connectionId}`);
  }
  invariant(req.round.document != null, "complete: round must be homed");
  const instance = (await orch.ensure(req.connectionId)) as CapabilityConnection;
  if (!connectionSupports(instance, "completion") || instance.complete == null) {
    throw new ConnectionMiss("noconnect", `connection ${req.connectionId} cannot complete`);
  }
  return instance.complete(req);
}

export async function internedDecideChoice(orch: Orchestrator, req: DecideChoiceRequest): Promise<DecideChoiceResult> {
  if (!Object.hasOwn(orch.connections, req.connectionId)) {
    throw new ConnectionMiss("noconnect", `unknown connection ${req.connectionId}`);
  }
  if (req.round != null) {
    invariant(req.round.document != null, "decideChoice: round must be homed");
  }
  const instance = (await orch.ensure(req.connectionId)) as CapabilityConnection;
  if (typeof instance.decideChoice === "function") {
    const result = await instance.decideChoice(req);
    stampChoiceRound(req, result.choice);
    return result;
  }
  if (typeof instance.decide === "function") {
    const questions = decideChoiceQuestion(req);
    const state = clipDecisionState(req.state, instance.decisionStateMaxChars?.(req.model, questions));
    const out = await instance.decide({
      model: req.model,
      state,
      images: req.images,
      questions,
      signal: req.signal,
    });
    const result = extractDecideChoiceResult(out, req.criteria, req.model);
    stampChoiceRound(req, result.choice);
    return result;
  }
  if (connectionSupports(instance, "completion") && instance.complete != null && req.round != null) {
    const prompt = buildDecideChoicePrompt(req);
    const schema = decideChoiceResponseSchema(req.criteria);
    runInAction(() => {
      if (req.round!.promptMessages.length === 0) {
        req.round!.promptMessages.push(
          new PromptMessage({ role: "system", content: prompt.system }),
          new PromptMessage({ role: "user", content: prompt.user }),
        );
      }
      if (req.round!.responseSchema == null) {
        req.round!.responseSchema = schema;
      }
      if (req.round!.completionMode !== "isolated") {
        req.round!.completionMode = "isolated";
      }
    });
    const completed = await instance.complete({
      model: req.model,
      promptText: prompt.user,
      responseSchemaJson: JSON.stringify(schema),
      systemNote: req.systemNote,
      signal: req.signal,
      round: req.round,
    });
    if (req.round.outcome != null && req.round.outcome !== "successful") {
      throw new Error(req.round.failReason?.trim() || req.round.endDetail?.trim() || "decision completion failed");
    }
    return parseDecideChoiceJson(completed.text, req.criteria, req.model);
  }
  throw new ConnectionMiss("noconnect", `connection ${req.connectionId} cannot decideChoice`);
}

export async function internedDecideYesno(orch: Orchestrator, req: DecideYesnoRequest): Promise<DecideYesnoResult> {
  if (!Object.hasOwn(orch.connections, req.connectionId)) {
    throw new ConnectionMiss("noconnect", `unknown connection ${req.connectionId}`);
  }
  if (req.round != null) {
    invariant(req.round.document != null, "decideYesno: round must be homed");
  }
  const instance = (await orch.ensure(req.connectionId)) as CapabilityConnection;
  if (typeof instance.decideYesno === "function") {
    const result = await instance.decideYesno(req);
    stampYesnoRound(req, result.answer);
    return result;
  }
  if (typeof instance.decide === "function") {
    const questions = decideYesnoQuestion(req);
    const state = clipDecisionState(req.state, instance.decisionStateMaxChars?.(req.model, questions));
    const out = await instance.decide({
      model: req.model,
      state,
      images: req.images,
      questions,
      signal: req.signal,
    });
    const result = extractDecideYesnoResult(out, req.model);
    stampYesnoRound(req, result.answer);
    return result;
  }
  if (connectionSupports(instance, "completion") && instance.complete != null && req.round != null) {
    const prompt = buildDecideYesnoPrompt(req);
    const schema = decideYesnoResponseSchema();
    runInAction(() => {
      if (req.round!.promptMessages.length === 0) {
        req.round!.promptMessages.push(
          new PromptMessage({ role: "system", content: prompt.system }),
          new PromptMessage({ role: "user", content: prompt.user }),
        );
      }
      if (req.round!.responseSchema == null) {
        req.round!.responseSchema = schema;
      }
      if (req.round!.completionMode !== "isolated") {
        req.round!.completionMode = "isolated";
      }
    });
    const completed = await instance.complete({
      model: req.model,
      promptText: prompt.user,
      responseSchemaJson: JSON.stringify(schema),
      systemNote: req.systemNote,
      signal: req.signal,
      round: req.round,
    });
    if (req.round.outcome != null && req.round.outcome !== "successful") {
      throw new Error(req.round.failReason?.trim() || req.round.endDetail?.trim() || "decision completion failed");
    }
    return parseDecideYesnoJson(completed.text, req.model);
  }
  throw new ConnectionMiss("noconnect", `connection ${req.connectionId} cannot decideYesno`);
}

function stampChoiceRound(req: DecideChoiceRequest, choice: string): void {
  if (req.round == null || req.round.isDone) return;
  const text = JSON.stringify({ choice });
  req.round.stampAnswer({ calls: [], text });
  req.round.succeed("settled", "", "null", { result: { text } });
}

function stampYesnoRound(req: DecideYesnoRequest, answer: boolean): void {
  if (req.round == null || req.round.isDone) return;
  const text = JSON.stringify({ answer });
  req.round.stampAnswer({ calls: [], text });
  req.round.succeed("settled", "", "null", { result: { text } });
}
