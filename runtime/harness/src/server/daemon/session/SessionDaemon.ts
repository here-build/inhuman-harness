import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { clampChars, SESSION_TITLE_MAX_CHARS } from "@inhuman.tools/tool-call-normalize/activity";
import { asUserPrompt, asSystemPrompt } from "@inhuman.tools/harness-commons";
import type { ShapeSubscribeFrame, SlotId, UiNode, UiSlotRowInsert } from "@inhuman.tools/harness-contract/schema";
import type { ParkReason } from "@inhuman.tools/harness-core";
import { fail, step, trace } from "@inhuman.tools/harness-commons/diagnostics";
import {
  SCHEME_REPL_TOOL_NAME,
  AskAgentSpec,
  bindSessionProjections,
  evalProgramOf,
  findEvalTurnByRequestId,
  findTurnById,
  type GrantRow,
  type GrantScope,
  HARNESS_CONSTITUTION,
  HOST_QUEUE_VERBS,
  isAtTip,
  isEvalRequestCancelled,
  mcpConnectionsEqual,
  mcpToolListStamp,
  parseStatuslineRefresh,
  ProgrammaticJob,
  refreshSystemPrompt,
  RegisteredToolsSet,
  resolvedTip,
  sessionMintPermissionMode,
  type SessionDocument,
  type SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SessionTurnEvalSpec,
  capClassMode,
  layerConfig,
  withClassMode,
  SystemToolJob,
  ToolSpec,
  userAttachmentIdentitySchema,
  type UserAttachmentIdentity,
  type UserVisualIdentity,
} from "@inhuman.tools/harness-model";
import {
  isSessionLocalKvKey,
  type KvProposal,
  sessionMintKvs,
  sessionMintLastUsedConnectionModel,
} from "@inhuman.tools/harness-model/shared";
import { schemeReplDescription, liveModelsOf, type CompletionFace } from "@inhuman.tools/harness-scheme";
import type { ActionFn } from "@inhuman.tools/plugin-sdk";
import { discoverProjectSkills, expandSkillPrompt, qualifySkills } from "@inhuman.tools/project-instructions/skills";
import type { ControlContract } from "@inhuman.tools/rpc/control";
import type { InferContractRouterInputs, InferContractRouterOutputs } from "@inhuman.tools/rpc";
import type { PermissionMode } from "@inhuman.tools/rpc/schemas";
import type { RuntimeContract } from "@inhuman.tools/rpc/runtime";
import { DoorSession } from "@inhuman.tools/substrate/doors";
import { namedWorkerIds, settleCancelledTurn } from "@inhuman.tools/turn/agent-calls";
import { turnRetentionJson } from "@inhuman.tools/turn/context";
import { CommandIdConflictError, SessionRuntime } from "@inhuman.tools/turn/runtime";
import type { CommandOkResult } from "@inhuman.tools/turn/session";
import { observable, reaction, runInAction } from "mobx";
import type { WebSocketServer } from "ws";

import { pluginStateSnapshotFromHead, restoreSessionPluginState, Refusal, toJS } from "#harness/extensions/index.js";
import { explainCall } from "#harness/policy-processor/explain.js";
import { scopes } from "#harness/policy-processor/scope.js";
import { isMcpDriver } from "#harness/providers/mcp/index.js";
import { suppressCacheDumpForSession } from "#harness/providers/openai-compat/cache-dump.js";
import {
  bindCompletionFace,
  bindSessionMediaReaders,
  OpenAiCompatActor,
} from "#harness/providers/openai-compat/index.js";
import { asyncIntent, DisposableBag } from "#harness/runtime/hba/index.js";
import { isPrivatePluginConnection, privateMcpConnectionKeysForBot } from "#harness/runtime/index.js";
import { type SessionCommandHost } from "#harness/session/index.js";
import { behaviorEntriesOf, bindSessionCatalog, type KernelToolCatalog } from "#harness/tool-catalog/index.js";
import { bindWorkspaceEnv, resolveEvalPermissionMode, unattendedFailureText } from "#harness/tool-runtime/index.js";

import { applyAckAnswer, applyAskAnswer, promptTtlOf } from "../../ask-answer.js";
import { blobKeyOf } from "../../blobs/bucket.js";
import { blobMimeOf } from "../../blobs/media.js";
import { vacuumSession, type VacuumCounts } from "../../blobs/vacuum.js";
import { rpcBadRequest, rpcConflict, rpcForbidden, rpcInvariant, rpcNotFound } from "../../rpc/errors.js";
import { SHELL_TOOL_NAME } from "../../toolkit/catalog.js";
import { sessionCatalog } from "../../toolkit/tool-table.js";
import { acceptPlane, type AcceptOptions } from "../../transport/accept.js";
import { PlaneHost } from "../../transport/plane-host.js";
import { attachPlane, type PresenceRoom } from "../../transport/plane.js";
import { applyPendingBotNotice } from "../bots/index.js";
import type { KernelDaemon } from "../kernel/KernelDaemon.js";
import { skillsHome } from "../kernel/settings-files.js";
import type { ProjectDaemon } from "../project/ProjectDaemon.js";
import { completeCallExceptionally } from "./agent-runtime.js";
import { formatBlobAttachmentId, validateAndClassifyAttachment } from "./attachment-host.js";
import { SessionCoreFsm } from "./session-core-fsm.js";
import { SessionOrchestrator } from "./SessionOrchestrator.js";
import {
  decodeVisualBytes,
  extractVisualSha256,
  fitVisual,
  formatBlobVisualId,
  modelSeesImages,
  type FittedVisual,
} from "./visual-store.js";

type RuntimeInputs = InferContractRouterInputs<RuntimeContract>;
type RuntimeOutputs = InferContractRouterOutputs<RuntimeContract>;
type ControlInputs = InferContractRouterInputs<ControlContract>;
type ControlOutputs = InferContractRouterOutputs<ControlContract>;

export const DEFAULT_CLIENT_KV_KEYS: readonly string[] = ["model", "connection", "reasoningEffort", "context", "mode"];

function evalProgramArgs(args: { readonly expr: string; readonly source?: string; readonly sourcePath?: string }): {
  expr: string;
  source?: string;
  sourcePath?: string;
  description: string;
} {
  return {
    expr: args.expr,
    // Host-initiated eval. Caption is optional; this one names the program.
    description: "eval program",
    ...(args.source == null ? {} : { source: args.source }),
    ...(args.sourcePath == null ? {} : { sourcePath: args.sourcePath }),
  };
}

function sameEvalProgramInput(
  program: ProgrammaticJob,
  args: {
    readonly expr: string;
    readonly source?: string;
    readonly sourcePath?: string;
  },
): boolean {
  const raw = program.args ?? {};
  return (
    program.expr === args.expr &&
    (typeof raw.source === "string" ? raw.source : "") === (args.source ?? "") &&
    (typeof raw.sourcePath === "string" ? raw.sourcePath : "") === (args.sourcePath ?? "")
  );
}

export class SessionDaemon extends PlaneHost {
  readonly doc: SessionDocument;
  readonly orchestrator: SessionOrchestrator;
  readonly sessionRuntime: SessionRuntime;
  readonly ready: Promise<void>;
  /** Teaching verbosity for scheme-repl envelope doors. Process-local, not a document field. */
  readonly doors = new DoorSession((line) => step(line));
  /** Held until the eval-admission flush receipt; honor must not start the program. */
  readonly evalAdmissionHeld = observable.box(false);
  readonly #room: PresenceRoom;
  readonly #seenTurns = new Map<string, SessionTurn>();
  readonly #dropBag = new DisposableBag();
  #parkDropped = false;
  #parkWait: Promise<void> | null = null;
  #runtimeDispose: Promise<void> | null = null;
  readonly #statuslineBag = new DisposableBag();
  #statuslineClockBag = new DisposableBag();
  #statuslineGitWatched = false;
  readonly #uiSlotsBag = new DisposableBag();
  #uiSlotsWriteChain: Promise<void> = Promise.resolve();
  readonly #uiSlotRevisions = new Map<string, number>();
  #behaviorsAttached = false;
  readonly #statuslineIntent = asyncIntent(
    async (ctx) => {
      const run = this.project.workspaceEnv?.runStatusline;
      if (run == null || this.closed) return undefined;
      const left = await run(this.kernel.doc.root.statusline);
      if (ctx.signal.aborted || this.closed) return undefined;
      let changed = false;
      runInAction(() => {
        if (this.root.statuslineLeft !== left) {
          this.root.statuslineLeft = left;
          changed = true;
        }
      });
      if (changed && !this.coreFsm.parked) {
        await this.syncUiSlots();
      }
      return left;
    },
    { strategy: "latest" },
  );
  readonly #uiSlotsIntent = asyncIntent(
    async (ctx) => {
      if (this.closed || this.coreFsm.parked) return undefined;
      const projection = await this.kernel.behavior.projectUiSlots({
        sessionId: this.sessionId,
        agent: this.orchestrator.behaviorAgent,
        signal: ctx.signal,
      });
      if (ctx.signal.aborted || this.closed || this.coreFsm.parked) return undefined;
      const left = this.root.statuslineLeft;
      const nextMap = new Map<
        string,
        { readonly slotId: SlotId; readonly ownerId: string; readonly nodeJson: string }
      >();
      for (const entry of projection.entries) {
        const id = `${this.sessionId}:${entry.slotId}:${entry.ownerId}`;
        nextMap.set(id, {
          slotId: entry.slotId,
          ownerId: entry.ownerId,
          nodeJson: JSON.stringify(entry.node),
        });
      }
      const emptyIds = new Set(projection.empty.map((entry) => `${this.sessionId}:${entry.slotId}:${entry.ownerId}`));
      const diagnosticIds = new Set(
        projection.diagnostics.map((diag) => `${this.sessionId}:${diag.slotId}:${diag.ownerId}`),
      );
      const evaluatedOwners = new Set(projection.evaluatedOwners);
      const statuslineId = `${this.sessionId}:statusline_left:core`;
      if (left !== "") {
        const node: UiNode = { type: "text", content: left };
        nextMap.set(statuslineId, {
          slotId: "statusline_left",
          ownerId: "core",
          nodeJson: JSON.stringify(node),
        });
      } else {
        emptyIds.add(statuslineId);
      }
      evaluatedOwners.add("core");

      const pruneUnowned = this.#behaviorsAttached;
      const enabledPlugins = pruneUnowned ? new Set(this.kernel.behavior.packages().map((pkg) => pkg.name)) : null;

      const write = async (): Promise<void> => {
        if (ctx.signal.aborted || this.closed || this.coreFsm.parked) return;
        const existingRows = await this.kernel.db.scan("ui_slots", {
          where: { kernelId: this.kernel.kernelId, sessionId: this.sessionId },
        });
        if (ctx.signal.aborted || this.closed || this.coreFsm.parked) return;
        const existingById = new Map(existingRows.map((row) => [row.id, row]));
        const now = Date.now();
        const upserts: UiSlotRowInsert[] = [];
        const deleteIds: string[] = [];
        for (const [id, next] of nextMap) {
          const prev = existingById.get(id);
          const knownRev = this.#uiSlotRevisions.get(id) ?? 0;
          if (prev !== undefined && prev.nodeJson === next.nodeJson) {
            if (prev.revision > knownRev) this.#uiSlotRevisions.set(id, prev.revision);
            continue;
          }
          const revision = Math.max(prev?.revision ?? 0, knownRev) + 1;
          this.#uiSlotRevisions.set(id, revision);
          upserts.push({
            id,
            kernelId: this.kernel.kernelId,
            sessionId: this.sessionId,
            slotId: next.slotId,
            ownerId: next.ownerId,
            revision,
            nodeJson: next.nodeJson,
            updatedAtMs: now,
          });
        }
        for (const row of existingRows) {
          if (nextMap.has(row.id)) continue;
          const knownRev = this.#uiSlotRevisions.get(row.id) ?? 0;
          if (row.revision > knownRev) this.#uiSlotRevisions.set(row.id, row.revision);
          if (diagnosticIds.has(row.id)) continue;
          if (emptyIds.has(row.id) || evaluatedOwners.has(row.ownerId)) {
            deleteIds.push(row.id);
            continue;
          }
          if (
            pruneUnowned &&
            row.ownerId !== "core" &&
            enabledPlugins !== null &&
            !enabledPlugins.has(row.ownerId.split(":")[0]!)
          ) {
            deleteIds.push(row.id);
          }
        }
        if (upserts.length === 0 && deleteIds.length === 0) return;
        await this.kernel.db.batch((tx) => {
          for (const id of deleteIds) tx.delete("ui_slots", id);
          if (upserts.length > 0) tx.setMany("ui_slots", upserts);
        });
      };

      const chained = this.#uiSlotsWriteChain.then(write, write);
      this.#uiSlotsWriteChain = chained.then(
        () => undefined,
        () => undefined,
      );
      await chained;
      return undefined;
    },
    { strategy: "latest" },
  );
  #mcpBlockStamp = "";
  #mcpCatalogStamp = "";
  #behaviorStamp = "";
  #actionChain: Promise<void> = Promise.resolve();
  readonly #hydrated: boolean;
  readonly coreFsm: SessionCoreFsm;
  #resolveReady = (): void => undefined;

  async #live(): Promise<SessionDaemon> {
    if (this.interpreting) return this;
    return (
      this.kernel.liveSession(this.sessionId) ??
      (this.root.agent.spec.recipeScope === "global"
        ? await this.kernel.globalSession(this.sessionId)
        : await this.project.session(this.sessionId))
    );
  }

  async #runSerialized<T>(run: () => T | Promise<T>, options?: { readonly flush?: boolean }): Promise<T> {
    const result = await this.#serialize(() => this.kernel.runInStoreContext(run, this.sessionId));
    if (!this.closed && options?.flush !== false) {
      const delta = this.doc.peekNodeDelta();
      if (delta.upserts.length > 0 || delta.deletes.length > 0) {
        await this.kernel.flushSession(this.doc);
      }
    }
    return result;
  }

  #throwCommandFail(failure: Exclude<CommandOkResult, { readonly ok: true }>): never {
    if (failure.notFound) throw rpcNotFound(failure.reason);
    if (failure.conflict) throw rpcConflict(failure.reason);
    throw rpcBadRequest(failure.reason);
  }

  async rename(title: string): Promise<RuntimeOutputs["sessions"]["rename"]> {
    const live = await this.#live();
    if (live !== this) return live.rename(title);
    return this.#runSerialized(() => ({ title: this.#applyRename(title).title }));
  }

  async patchSettings(
    patch: Omit<RuntimeInputs["sessions"]["patchSettings"], "sessionId">,
    options?: { readonly isClient?: boolean },
  ): Promise<RuntimeOutputs["sessions"]["patchSettings"]> {
    const live = await this.#live();
    if (live !== this) return live.patchSettings(patch, options);
    const isClient = options?.isClient === true;
    const proposals: KvProposal[] = [];
    const pushValue = (key: string, value: string | null | undefined): void => {
      if (value === undefined) return;
      proposals.push(value === null ? { form: "kv-clear", key } : { form: "kv-set", key, value });
    };
    pushValue("model", patch.model);
    pushValue("connection", patch.connectionId);
    pushValue("reasoningEffort", patch.reasoningEffort);
    pushValue("context", patch.context);
    pushValue("mode", patch.mode);
    if (patch.disabledMcpConnections !== undefined) {
      for (const [connId, disabled] of Object.entries(patch.disabledMcpConnections)) {
        const key = `mcp-disabled:${connId}`;
        proposals.push(disabled ? { form: "kv-set", key, value: "1" } : { form: "kv-clear", key });
      }
    }
    if (isClient) {
      const allowedKvKeys = new Set(this.kernel.clientPolicy?.allowedKvKeys ?? DEFAULT_CLIENT_KV_KEYS);
      for (const proposal of proposals) {
        const key = proposal.key;
        const allowed =
          key !== "" &&
          key !== "judgeConnection" &&
          key !== "judgeModel" &&
          key !== "decisionConnection" &&
          key !== "decisionModel" &&
          key !== "embeddingConnection" &&
          key !== "embeddingModel" &&
          key !== "summaryConnection" &&
          key !== "summaryModel" &&
          (allowedKvKeys.has(key) || (key.startsWith("mcp-disabled:") && allowedKvKeys.has("disabledMcpConnections")));
        if (!allowed) {
          throw rpcForbidden(`client kv key "${key}" is not allowed`);
        }
      }
    }
    if (proposals.length === 0) return { ok: true };
    const remember = !isClient;
    return this.#runSerialized(() => {
      step(
        `sessions.patchSettings ${proposals.map((p) => (p.form === "kv-set" ? `${p.key}=${p.value}` : `!${p.key}`)).join(" ")}`,
      );
      this.#write("session", proposals, remember, !isClient);
      return { ok: true as const };
    });
  }

  async compact(
    input: Omit<RuntimeInputs["sessions"]["compact"], "sessionId">,
  ): Promise<RuntimeOutputs["sessions"]["compact"]> {
    const live = await this.#live();
    if (live !== this) return live.compact(input);
    return this.#runSerialized(async () => {
      if (input.upToTurnId !== undefined && this.root.head?.uuid !== input.upToTurnId) {
        throw rpcConflict(`upToTurnId "${input.upToTurnId}" does not match current head turn`);
      }
      const result = await this.sessionRuntime.compact(this.#commandHost(), input.focus ?? "");
      if (!result.ok) {
        if (result.invalid) throw rpcBadRequest(result.reason);
        return { accepted: false, reason: result.reason };
      }
      const admitted = this.coreFsm.admitCommand(`compact:${randomUUID()}`, input.focus ?? "", {
        kind: "compact",
        turn_id: this.root.head?.uuid ?? "",
        result_json: JSON.stringify({ accepted: true }),
      });
      this.coreFsm.ackCheckpoint(admitted.checkpoint);
      return { accepted: true };
    });
  }

  async uploadAttachment(file: File): Promise<UserAttachmentIdentity> {
    const live = await this.#live();
    if (live !== this) return live.uploadAttachment(file);
    return this.#runSerialized(async () => {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const validated = validateAndClassifyAttachment({
        name: file.name || "attachment.bin",
        declaredMime: file.type || "",
        bytes,
        maxBytes: this.kernel.maxAttachmentBytes,
        inlineTextMaxBytes: this.kernel.inlineTextAttachmentMaxBytes,
      });
      if (!validated.ok) throw rpcBadRequest(validated.reason);
      const enriched = await this.kernel.enrichAttachment?.({
        sessionId: this.sessionId,
        name: validated.name,
        mime: validated.mime,
        bytes,
      });
      const finalMime = enriched?.mime ?? validated.mime;
      let previewMeta:
        { blobId: string; mime: "image/webp" | "image/png" | "image/jpeg"; width: number; height: number } | undefined;
      const candidatePreview = enriched?.preview;
      if (
        candidatePreview !== undefined &&
        candidatePreview.bytes.byteLength > 0 &&
        candidatePreview.bytes.byteLength <= 256 * 1024 &&
        Number.isInteger(candidatePreview.width) &&
        candidatePreview.width > 0 &&
        Number.isInteger(candidatePreview.height) &&
        candidatePreview.height > 0
      ) {
        const previewSha = createHash("sha256").update(candidatePreview.bytes).digest("hex");
        this.kernel.blobs.write(candidatePreview.bytes, candidatePreview.mime);
        this.kernel.recordSessionBlob(this.sessionId, previewSha, candidatePreview.bytes.byteLength);
        previewMeta = {
          blobId: previewSha,
          mime: candidatePreview.mime,
          width: candidatePreview.width,
          height: candidatePreview.height,
        };
      }
      const mergedMeta =
        validated.meta === undefined && enriched?.meta === undefined && previewMeta === undefined
          ? undefined
          : {
              ...validated.meta,
              ...enriched?.meta,
              ...(previewMeta !== undefined ? { preview: previewMeta } : {}),
            };
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const id = formatBlobAttachmentId(sha256, randomUUID().slice(0, 8));
      const candidate = userAttachmentIdentitySchema.safeParse({
        id,
        name: validated.name,
        mime: finalMime,
        size: bytes.byteLength,
        kind: enriched?.kind ?? validated.kind,
        sha256,
        ...(enriched?.summary !== undefined ? { summary: enriched.summary } : {}),
        ...(mergedMeta !== undefined ? { meta: mergedMeta } : {}),
      });
      if (!candidate.success) {
        throw rpcBadRequest(`invalid attachment metadata: ${candidate.error.message}`);
      }
      this.kernel.blobs.write(bytes, finalMime);
      this.kernel.recordSessionBlob(this.sessionId, sha256, bytes.byteLength);
      runInAction(() => {
        this.root.stageAttachment(candidate.data);
      });
      await Promise.all([this.kernel.flushSession(this.doc), this.kernel.blobs.flush()]);
      return candidate.data;
    });
  }

  async startTurn(
    input: Omit<RuntimeInputs["turns"]["start"], "sessionId">,
  ): Promise<RuntimeOutputs["turns"]["start"]> {
    const live = await this.#live();
    if (live !== this) return live.startTurn(input);
    return this.#runSerialized(async () => {
      const incoming = input.visuals ?? [];
      const incomingAttachments = input.attachments ?? [];
      const idempotencyInput =
        input.idempotencyKey === undefined
          ? undefined
          : JSON.stringify({
              prompt: input.prompt,
              visuals: incoming.map((visual) => ({
                mime: visual.mime,
                sha256: createHash("sha256").update(visual.bytesBase64).digest("hex"),
                sourcePath: visual.sourcePath ?? null,
              })),
              attachments: incomingAttachments.map((attachment) => attachment.id),
            });
      const isReplay = input.idempotencyKey !== undefined && this.sessionRuntime.hasCommand(input.idempotencyKey);
      if (isReplay) {
        let result: Awaited<ReturnType<SessionRuntime["startTurn"]>>;
        try {
          result = await this.sessionRuntime.startTurn(
            this.#commandHost(),
            { prompt: input.prompt },
            input.idempotencyKey,
            idempotencyInput,
          );
        } catch (error) {
          if (error instanceof CommandIdConflictError) throw rpcConflict(error.message);
          throw error;
        }
        if (!result.ok) this.#throwCommandFail(result);
        return { turnId: result.turnId };
      }
      if (this.root.findRunningTurn() != null) {
        throw rpcConflict("already-running");
      }
      if (incoming.length > 0) {
        const connectionId = (this.root.kvs.connection ?? "").trim();
        if (connectionId === "") throw rpcBadRequest("connection is required");
        const spec = this.kernel.connections[connectionId];
        if (!modelSeesImages(this.root.kvs.model ?? "", spec?.live.modelCapabilities)) {
          throw rpcBadRequest("this model can't see images");
        }
      }
      const visuals = incoming.length === 0 ? undefined : await this.#seatVisuals(incoming);
      const attachments =
        incomingAttachments.length === 0 ? undefined : await this.#resolveAttachments(incomingAttachments);
      await this.#warmMcpConnections();
      let result: Awaited<ReturnType<SessionRuntime["startTurn"]>>;
      try {
        result = await this.sessionRuntime.startTurn(
          this.#commandHost(),
          {
            prompt: input.prompt,
            ...(visuals === undefined ? {} : { visuals }),
            ...(attachments === undefined ? {} : { attachments }),
          },
          input.idempotencyKey,
          idempotencyInput,
        );
      } catch (error) {
        if (error instanceof CommandIdConflictError) throw rpcConflict(error.message);
        throw error;
      }
      if (!result.ok) this.#throwCommandFail(result);
      const admitted = this.coreFsm.admitCommand(
        input.idempotencyKey ?? `start-turn:${result.turnId}`,
        idempotencyInput ?? input.prompt,
        {
          kind: "start_turn",
          turn_id: result.turnId,
          result_json: JSON.stringify({ turnId: result.turnId }),
        },
      );
      if (admitted.rejected?.code === "command_id_conflict") {
        throw rpcConflict(`command id '${input.idempotencyKey}' already used for different input`);
      }
      this.coreFsm.ackCheckpoint(admitted.checkpoint);
      if (attachments !== undefined) {
        runInAction(() => {
          for (const att of attachments) {
            if (this.root.stagedAttachments[att.id] !== undefined) {
              this.root.unstageAttachment(att.id);
            }
          }
        });
      }
      return { turnId: result.turnId };
    });
  }

  async steerTurn(
    input: Omit<RuntimeInputs["turns"]["steer"], "sessionId">,
  ): Promise<RuntimeOutputs["turns"]["steer"]> {
    const live = await this.#live();
    if (live !== this) return live.steerTurn(input);
    return this.#runSerialized(async () => {
      const result = await this.sessionRuntime.steer(this.#commandHost(), {
        turnId: input.turnId,
        prompt: input.prompt,
      });
      if (!result.ok) this.#throwCommandFail(result);
      const admitted = this.coreFsm.admitCommand(`steer:${input.turnId}:${randomUUID()}`, input.prompt, {
        kind: "steer",
        result_json: JSON.stringify({ ok: true }),
      });
      this.coreFsm.ackCheckpoint(admitted.checkpoint);
      trace("harness:turn", `admit steer chars=${input.prompt.trim().length}`);
      return { ok: true as const };
    });
  }

  async continueTurn(turnId: string): Promise<RuntimeOutputs["turns"]["continue"]> {
    const live = await this.#live();
    if (live !== this) return live.continueTurn(turnId);
    return this.#runSerialized(async () => {
      if (this.root.findRunningTurn() == null) {
        await this.#warmMcpConnections();
      }
      const result = await this.sessionRuntime.continueTurn(this.#commandHost(), { turnId });
      if (!result.ok) this.#throwCommandFail(result);
      return { ok: true as const };
    });
  }

  async cancelTurn(turnId: string): Promise<RuntimeOutputs["turns"]["cancel"]> {
    const live = await this.#live();
    if (live !== this) return live.cancelTurn(turnId);
    return this.#runSerialized(async () => {
      const target = findTurnById(this.root, turnId) ?? this.#commandHost().loadTurn?.(turnId);
      rpcInvariant(target != null, `unknown turn ${turnId}`, "NOT_FOUND");
      const result = await this.sessionRuntime.cancel(this.#commandHost(), { turnId });
      await this.kernel.flushSession(this.doc);
      this.coreFsm.requestCancel(turnId, "user");
      this.coreFsm.ackCheckpoint(null);
      return result;
    });
  }

  async rewindTurn(turnId: string): Promise<RuntimeOutputs["turns"]["rewind"]> {
    const live = await this.#live();
    if (live !== this) return live.rewindTurn(turnId);
    return this.#runSerialized(async () => {
      const invalidated: string[] = [];
      let cursor = this.root.head;
      const seen = new Set<SessionTurn>();
      while (cursor instanceof SessionTurn && cursor.uuid !== turnId && !seen.has(cursor)) {
        seen.add(cursor);
        invalidated.push(cursor.uuid);
        cursor = cursor.turnTail instanceof SessionTurn ? cursor.turnTail : null;
      }
      const result = await this.sessionRuntime.rewind(this.#commandHost(), turnId);
      if (!result.ok) this.#throwCommandFail(result);
      const rewound = this.coreFsm.rewind(turnId, invalidated);
      this.coreFsm.ackCheckpoint(rewound.checkpoint);
      await this.syncUiSlots();
      return { turnId: result.turnId };
    });
  }

  async retryTurn(turnId: string): Promise<RuntimeOutputs["turns"]["retry"]> {
    const live = await this.#live();
    if (live !== this) return live.retryTurn(turnId);
    return this.#runSerialized(async () => {
      await this.sessionRuntime.flush();
      const result = await this.sessionRuntime.retry(this.#commandHost(), turnId);
      if (!result.ok) this.#throwCommandFail(result);
      return { turnId: this.root.head?.uuid ?? turnId };
    });
  }

  async enqueuePrompt(prompt: string): Promise<RuntimeOutputs["queue"]["enqueue"]> {
    const live = await this.#live();
    if (live !== this) return live.enqueuePrompt(prompt);
    return this.#runSerialized(async () => {
      const result = await this.sessionRuntime.enqueue(this.#commandHost(), { prompt });
      if (!result.ok) this.#throwCommandFail(result);
      const admitted = this.coreFsm.admitCommand(`enqueue:${result.itemId}`, inputPromptDigest(prompt), {
        kind: "enqueue",
        result_json: JSON.stringify({ itemId: result.itemId }),
      });
      this.coreFsm.ackCheckpoint(admitted.checkpoint);
      trace("harness:turn", `admit queue chars=${prompt.trim().length}`);
      return { itemId: result.itemId };
    });
  }

  async steerQueued(
    input: Omit<RuntimeInputs["queue"]["steer"], "sessionId">,
  ): Promise<RuntimeOutputs["queue"]["steer"]> {
    const live = await this.#live();
    if (live !== this) return live.steerQueued(input);
    return this.#runSerialized(async () => {
      const result = await this.sessionRuntime.steerQueued(this.#commandHost(), input);
      if (result.ok) {
        const admitted = this.coreFsm.admitCommand(`steer-queued:${input.itemId}:${randomUUID()}`, input.itemId, {
          kind: "steer",
          result_json: JSON.stringify({ promoted: true }),
        });
        this.coreFsm.ackCheckpoint(admitted.checkpoint);
      }
      return { promoted: result.ok };
    });
  }

  async removeQueued(itemId: string): Promise<RuntimeOutputs["queue"]["remove"]> {
    const live = await this.#live();
    if (live !== this) return live.removeQueued(itemId);
    return this.#runSerialized(async () => {
      const result = await this.sessionRuntime.removeQueued(this.#commandHost(), { itemId });
      return { removed: result.ok };
    });
  }

  /**
   * Settle an ask, ack, or combined approval without blocking behind `#actionChain`
   * so human answers unpark waiting turns immediately.
   */
  async decideApproval(
    input: Omit<RuntimeInputs["approvals"]["decide"], "sessionId">,
    options?: { readonly isClient?: boolean },
  ): Promise<RuntimeOutputs["approvals"]["decide"]> {
    const live = await this.#live();
    if (live !== this) return live.decideApproval(input, options);
    return this.kernel.runInStoreContext(() => {
      const isClient = options?.isClient === true;
      const roots = [this.root, ...namedWorkerIds(this.root).flatMap((id) => this.kernel.sessionDoc(id)?.root ?? [])];
      let targetRoot: SessionRoot | undefined;
      let leaf;
      for (const candidateRoot of roots) {
        const found = candidateRoot.findRunningTurn()?.approvalLeaves.find((job) => job.uuid === input.approvalId);
        if (found !== undefined) {
          targetRoot = candidateRoot;
          leaf = found;
          break;
        }
      }
      if (
        targetRoot === undefined ||
        leaf === undefined ||
        leaf.completed ||
        leaf.cancelled ||
        leaf.humanApprove !== null
      ) {
        return { settled: false, reason: "not-pending" as const };
      }
      if (leaf.policyResult === "block") {
        return { settled: false, reason: "block" as const };
      }
      const isAsk = leaf.needsHumanForTier;
      const isAck = leaf.ackPending;
      if (!isAsk && !isAck) {
        return { settled: false, reason: "not-pending" as const };
      }

      if (isAsk) {
        const result = applyAskAnswer(
          this.root,
          leaf,
          {
            allow: input.decision === "allow",
            ...(input.comment === undefined ? {} : { comment: input.comment }),
            ...(input.widenPath === undefined ? {} : { widen: input.widenPath }),
            ...(input.grant === undefined ? {} : { store: input.grant }),
            ...(input.ackGrant === undefined ? {} : { ackStore: input.ackGrant }),
            ...(input.hideMcpTool === undefined ? {} : { persist: input.hideMcpTool }),
          },
          this.#answerEnv("g", isClient),
        );
        if (!result.ok) {
          return { settled: false, reason: result.reason };
        }
        if (result.grant !== undefined || result.ack !== undefined || input.ackGrant !== undefined) {
          scopes.get(this.root).reconcileGrants();
        }
        this.#flushAnsweredSession(targetRoot.sessionId);
        return {
          settled: true,
          ...(result.grant === undefined ? {} : { grantId: result.grant.id, grant: result.grant }),
          ...(result.ack === undefined ? {} : { ackId: result.ack.id, ack: result.ack }),
        };
      }

      const result = applyAckAnswer(
        this.root,
        leaf,
        {
          accept: input.decision === "allow",
          ...(input.ackGrant !== undefined
            ? { store: input.ackGrant }
            : input.grant !== undefined
              ? { store: input.grant }
              : {}),
          ...(input.comment === undefined ? {} : { comment: input.comment }),
        },
        this.#answerEnv("a", isClient),
      );
      if (!result.ok) {
        return { settled: false, reason: result.reason };
      }
      if (result.ack !== undefined) {
        scopes.get(this.root).reconcileGrants();
      }
      this.#flushAnsweredSession(targetRoot.sessionId);
      return {
        settled: true,
        ...(result.ack === undefined ? {} : { ackId: result.ack.id, ack: result.ack }),
      };
    }, this.sessionId);
  }

  async setPermissionMode(
    mode: PermissionMode,
    options?: { readonly isClient?: boolean },
  ): Promise<RuntimeOutputs["policy"]["setMode"]> {
    const live = await this.#live();
    if (live !== this) return live.setPermissionMode(mode, options);
    rpcInvariant(this.kernel.isPermissionModeAllowed(mode), `policy.setMode: permission mode "${mode}" is not allowed`);
    const isClient = options?.isClient === true;
    return this.#runSerialized(() => {
      step(`policy.setMode ${mode}`);
      if (isClient) {
        this.root.writeChoicePermissionMode(mode);
      } else {
        this.#writeDefaultPermissionMode(mode);
      }
      return { mode };
    });
  }

  async setClassMode(
    classId: RuntimeInputs["policy"]["setClassMode"]["classId"],
    mode: RuntimeInputs["policy"]["setClassMode"]["mode"],
  ): Promise<RuntimeOutputs["policy"]["setClassMode"]> {
    const live = await this.#live();
    if (live !== this) return live.setClassMode(classId, mode);
    return this.#runSerialized(() => {
      step(`policy.setClassMode ${classId} ${mode ?? "clear"}`);
      const effectiveMode = mode === null ? null : capClassMode(classId, mode);
      const next = withClassMode(layerConfig(this.root.authorizationOverlayJson), classId, effectiveMode);
      const json = Object.keys(next).length === 0 ? "" : JSON.stringify(next);
      runInAction(() => this.root.replaceAuthorizationOverlay(json));
      return { effectiveMode };
    });
  }

  async explainPolicy(
    input: Omit<RuntimeInputs["policy"]["explain"], "sessionId">,
  ): Promise<RuntimeOutputs["policy"]["explain"]> {
    const live = await this.#live();
    if (live !== this) return live.explainPolicy(input);
    return this.#runSerialized(
      () => explainCall(scopes.get(this.root), input.probe, { mode: input.mode, unattended: input.unattended }),
      { flush: false },
    );
  }

  async invokePluginAction(
    input: Omit<RuntimeInputs["plugins"]["invoke"], "sessionId">,
  ): Promise<RuntimeOutputs["plugins"]["invoke"]> {
    const live = await this.#live();
    if (live !== this) return live.invokePluginAction(input);
    return this.#runSerialized(async () => {
      step(`plugins.invoke ${input.plugin} ${input.action}`);
      try {
        const record = { ...input.input };
        const enabled = this.project.doc?.root.pluginsConfigured
          ? this.project.effectiveEnabledPlugins
          : this.kernel.effectiveEnabledPluginNames();
        const compiledAction = this.kernel.catalog.pluginInstall.plugins
          .get(input.plugin)
          ?.definition.actions.find((entry) => entry.name === input.action);
        const runtimeAction = this.kernel.runtimePlugins[input.plugin]?.actions.find(
          (entry) => entry.name === input.action,
        );
        const action = compiledAction ?? runtimeAction;
        if (action !== undefined) {
          if (!enabled.has(input.plugin)) {
            return { ok: false as const, error: `plugin ${input.plugin} is not enabled` };
          }
          const parsedInput = action.input != null ? action.input.parse(record) : record;
          const runAction = action.run as ActionFn;
          const result = await runAction(parsedInput, {
            sessionId: this.sessionId,
            projectId: this.project.projectId || this.project.path,
            workspacePath: this.project.path,
            scope: "session",
          });
          if (result instanceof Refusal) return { ok: false as const, error: result.message };
          return { ok: true as const, value: result };
        }
        if (!enabled.has(input.plugin)) {
          return { ok: false as const, error: `plugin ${input.plugin} is not enabled` };
        }
        const value = await this.kernel.behavior.callState({
          plugin: input.plugin,
          scope: "session",
          agentId: this.sessionId,
          projectId: this.project.projectId || this.project.path,
          method: input.action,
          args: record,
        });
        if (value instanceof Refusal) return { ok: false as const, error: value.message };
        await this.syncUiSlots();
        return { ok: true as const, value: toJS(value) };
      } catch (error) {
        return {
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
  }

  async admitEval(
    input: Omit<ControlInputs["sessions"]["eval"], "sessionId">,
  ): Promise<ControlOutputs["sessions"]["eval"]> {
    const live = await this.#live();
    if (live !== this) return live.admitEval(input);
    return this.#runSerialized(async () => {
      const existing = findEvalTurnByRequestId(this.root, input.requestId);
      if (existing != null) {
        const program = evalProgramOf(existing);
        if (
          existing.evalSpec?.permissionMode !== input.policy ||
          program == null ||
          !sameEvalProgramInput(program, input)
        ) {
          throw rpcConflict("eval requestId already admitted with different input");
        }
        return {
          ok: true as const,
          turnId: existing.uuid,
          programId: program.uuid,
        };
      }
      rpcInvariant(!isEvalRequestCancelled(this.root, input.requestId), "eval request was cancelled", "CONFLICT");
      const rawPolicy = input.policy ?? "auto";
      const policy = resolveEvalPermissionMode(rawPolicy);
      if (policy == null || !this.kernel.isPermissionModeAllowed(policy)) {
        return {
          ok: false as const,
          code: "policy_unavailable" as const,
          text: unattendedFailureText("policy_unavailable", rawPolicy),
        };
      }
      rpcInvariant(this.root.findRunningTurn() == null, "already running", "CONFLICT");
      await this.#warmMcpConnections();
      const constitution = this.#constitution();
      const tail =
        this.root.head ??
        new SessionSystemPrompt({
          constitution,
          env: this.#sessionEnv(),
          skills: this.root.skills.map((skill) => skill.clone()),
        });
      const program = new ProgrammaticJob({
        toolCallId: "program",
        argsJson: JSON.stringify(evalProgramArgs(input)),
      });
      const turn = new SessionTurn({
        turnTail: tail,
        prompt: asUserPrompt(""),
        evalSpec: new SessionTurnEvalSpec({
          requestId: input.requestId,
          permissionMode: policy,
        }),
        permissionMode: policy,
        queue: [program],
        toolsDefinition: this.#toolsDefinitionFor(tail),
        retentionJson: this.#retentionJson(),
      });
      const previousHead = this.root.head;
      const previousTip = this.root.tip;
      let evalAdmit = this.coreFsm.admitCommand(
        `eval:${input.requestId}`,
        JSON.stringify({ expr: input.expr, source: input.source ?? "", sourcePath: input.sourcePath ?? "", policy }),
        {
          kind: "start_turn",
          turn_id: turn.uuid,
          result_json: JSON.stringify({ ok: true, turnId: turn.uuid, programId: program.uuid }),
        },
      );
      try {
        await this.kernel.flushSession(this.doc);
      } catch (error) {
        this.coreFsm.storageFailed(evalAdmit.checkpoint, error instanceof Error ? error.message : String(error));
        throw rpcBadRequest("eval admission could not be persisted");
      }
      if (isEvalRequestCancelled(this.root, input.requestId)) {
        this.coreFsm.ackCheckpoint(evalAdmit.checkpoint);
        throw rpcConflict("eval request was cancelled");
      }
      try {
        runInAction(() => {
          this.evalAdmissionHeld.set(true);
          this.root.head = turn;
          this.root.tip = turn;
          refreshSystemPrompt(turn, {
            constitution,
            env: this.#sessionEnv(),
          });
        });
        if (isEvalRequestCancelled(this.root, input.requestId)) {
          await this.sessionRuntime.cancel(this.#commandHost(), { requestId: input.requestId });
        }
        await this.kernel.flushSession(this.doc);
        evalAdmit = this.coreFsm.ackCheckpoint(null);
      } catch (error) {
        this.coreFsm.storageFailed(evalAdmit.checkpoint, error instanceof Error ? error.message : String(error));
        runInAction(() => this.#abandonAdmission(turn, previousHead, previousTip, input.requestId));
        throw rpcBadRequest("eval admission could not be persisted");
      } finally {
        runInAction(() => this.evalAdmissionHeld.set(false));
      }
      step(`eval ${input.requestId}`);
      return {
        ok: true as const,
        turnId: turn.uuid,
        programId: program.uuid,
      };
    });
  }

  async cancelEval(requestId: string): Promise<ControlOutputs["sessions"]["cancelEval"]> {
    const live = await this.#live();
    if (live !== this) return live.cancelEval(requestId);
    return this.#runSerialized(async () => {
      const existing = findEvalTurnByRequestId(this.root, requestId);
      const alreadyCancelled = isEvalRequestCancelled(this.root, requestId);
      await this.sessionRuntime.cancel(this.#commandHost(), { requestId });
      await this.kernel.flushSession(this.doc);
      if (existing != null) {
        this.coreFsm.requestCancel(existing.uuid, "user");
        this.coreFsm.ackCheckpoint(null);
      }
      return { cancelled: existing != null || !alreadyCancelled };
    });
  }

  async setResident(resident: boolean): Promise<ControlOutputs["sessions"]["setResident"]> {
    const live = await this.#live();
    if (live !== this) return live.setResident(resident);
    return this.#runSerialized(() => {
      this.root.agent.spec.resident = resident;
      return { resident };
    });
  }

  async vacuumBlobs(dryRun = false): Promise<ControlOutputs["sessions"]["vacuumBlobs"]> {
    const live = await this.#live();
    if (live !== this) return live.vacuumBlobs(dryRun);
    return this.#runSerialized(
      async () => {
        const imageBytesBefore = this.#imageBytes();
        let counts: VacuumCounts;
        try {
          counts = vacuumSession(
            this.root,
            (bytes, mime) => {
              const ref = this.kernel.blobs.write(bytes, mime);
              if (!dryRun) {
                this.kernel.recordSessionBlob(this.sessionId, ref.sha256, bytes.byteLength);
              }
              return ref;
            },
            {
              dryRun,
              read: (sha256) => this.kernel.blobs.readSync(sha256)?.bytes ?? null,
            },
          );
        } catch (error) {
          // What moved before the stop is moved for good; the snapshot reclaims it.
          if (!dryRun) await this.kernel.flushSession(this.doc, { force: true }).catch(() => undefined);
          throw error;
        }
        step(`blobs.vacuum${dryRun ? " (dry run)" : ""} ${JSON.stringify(counts)}`);
        // The update log still holds the text it was first written with; only a snapshot of the live document drops it.
        if (!dryRun) await this.kernel.flushSession(this.doc, { force: true });
        return { dryRun, ...counts, imageBytesBefore, imageBytesAfter: dryRun ? imageBytesBefore : this.#imageBytes() };
      },
      { flush: false },
    );
  }

  async readVisualAsset(visualId: string): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | null> {
    const visual = seatedVisual(this.root.head, visualId);
    const sha256 = extractVisualSha256(visual?.id ?? visualId);
    const owned = visual !== null || (sha256 !== null && (await this.kernel.hasSessionBlob(this.sessionId, sha256)));
    if (!owned) return null;
    let bytes = this.kernel.visuals.read(this.sessionId, visualId);
    if (bytes == null && sha256 !== null) {
      await this.kernel.blobs.warm([blobKeyOf(sha256)]);
      bytes = this.kernel.visuals.read(this.sessionId, visualId);
    }
    if (bytes == null) return null;
    return {
      bytes,
      mime: visual?.mime ?? blobMimeOf(bytes),
    };
  }

  async readAttachmentAsset(
    attachmentId: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly mime: string; readonly name: string } | null> {
    const identity = this.root.findSeatedOrStagedAttachment(attachmentId);
    if (identity !== null) {
      if (identity.sha256 !== undefined) {
        let blob = this.kernel.blobs.readSync(identity.sha256);
        if (blob === null) {
          await this.kernel.blobs.warm([blobKeyOf(identity.sha256)]);
          blob = this.kernel.blobs.readSync(identity.sha256);
        }
        if (blob !== null) {
          return { bytes: blob.bytes, mime: identity.mime, name: identity.name };
        }
      }
      if (this.kernel.attachmentHost !== undefined) {
        const fromHost = await this.kernel.attachmentHost.readAttachmentBytes(this.sessionId, attachmentId);
        if (fromHost !== null) {
          return { bytes: fromHost.bytes, mime: fromHost.mime, name: fromHost.name ?? identity.name };
        }
      }
      return null;
    }
    if (this.kernel.attachmentHost !== undefined) {
      const fromHost = await this.kernel.attachmentHost.readAttachmentBytes(this.sessionId, attachmentId);
      if (fromHost !== null) {
        return { bytes: fromHost.bytes, mime: fromHost.mime, name: fromHost.name ?? "attachment.bin" };
      }
    }
    return null;
  }

  constructor(
    readonly project: ProjectDaemon,
    readonly sessionId: string,
    existing: SessionDocument,
    restored: boolean,
  ) {
    super();
    this.doc = existing;
    this.#hydrated = restored;
    this.#room = this.kernel.sessionRoom(this.sessionId, this.doc.awareness);
    const recordSeenTurns = (): void => {
      for (const turn of this.doc.getAllOfType(SessionTurn)) {
        this.#seenTurns.set(turn.uuid, turn);
      }
    };
    recordSeenTurns();
    this.#dropBag.add(this.doc.onPatch(recordSeenTurns));
    this.#statuslineBag.add(() => this.#statuslineClockBag.dispose());
    this.#statuslineBag.add(this.#statuslineIntent);
    this.#uiSlotsBag.add(this.#uiSlotsIntent);
    if (!this.#hydrated) {
      runInAction(() => {
        if (!project.globalHost && this.doc.root.projectId === "") {
          this.doc.root.projectId = project.projectId;
        }
        this.doc.root.authorizationManagedSetJson = project.kernel.managedAuthSetJson;
        this.doc.root.authorizationManagedRequireJson = project.kernel.managedAuthRequireJson;
        this.doc.root.allowedPermissionModesJson = project.kernel.allowedPermissionModesJson;
        const seed = sessionMintKvs(project.kernel.doc.root.kvs, project.root.kvs);
        if (seed.length > 0) this.doc.root.applyKvs(seed);
        const lastUsed = sessionMintLastUsedConnectionModel(
          project.kernel.doc.root.lastUsedConnectionModel,
          project.root.lastUsedConnectionModel,
        );
        if (Object.keys(lastUsed).length > 0) this.doc.root.lastUsedConnectionModel = lastUsed;
        const policy = project.kernel.clampPermissionMode(
          sessionMintPermissionMode(project.kernel.doc.root.defaultPermissionMode, project.root.defaultPermissionMode),
        );
        if (this.doc.root.standingPermissionMode !== policy) this.doc.root.standingPermissionMode = policy;
        this.#syncSkills();
      });
    } else {
      runInAction(() => {
        if (!project.globalHost && this.doc.root.projectId === "") {
          this.doc.root.projectId = project.projectId;
        }
        this.doc.root.authorizationManagedSetJson = project.kernel.managedAuthSetJson;
        this.doc.root.authorizationManagedRequireJson = project.kernel.managedAuthRequireJson;
        this.doc.root.allowedPermissionModesJson = project.kernel.allowedPermissionModesJson;
        const clampedStanding = project.kernel.clampPermissionMode(this.doc.root.standingPermissionMode);
        if (this.doc.root.standingPermissionMode !== clampedStanding) {
          this.doc.root.standingPermissionMode = clampedStanding;
        }
        if (this.doc.root.head?.permissionMode != null) {
          const clampedHead = project.kernel.clampPermissionMode(this.doc.root.head.permissionMode);
          if (this.doc.root.head.permissionMode !== clampedHead) {
            this.doc.root.head.permissionMode = clampedHead;
          }
        }
      });
    }
    this.sessionRuntime = new SessionRuntime(this.doc, {
      kind: "durable",
      commit: async (checkpoint) => {
        await this.kernel.flushSession(this.doc, { checkpoint });
        return {
          sessionId: checkpoint.sessionId,
          incarnation: checkpoint.incarnation,
          revision: checkpoint.revision,
        };
      },
    });
    this.coreFsm = new SessionCoreFsm(this.doc, this.sessionRuntime.incarnation);
    const ownershipSignal = this.sessionRuntime.ownershipSignal;
    const onOwnershipAbort = (): void => {
      const raw = ownershipSignal.reason;
      const reason: ParkReason = raw === "replaced" || raw === "destroyed" ? raw : "ownership_lost";
      this.kernel.dropReservation(this.sessionId);
      this.coreFsm.park(reason);
    };
    ownershipSignal.addEventListener("abort", onOwnershipAbort, { once: true });
    this.#dropBag.add(() => ownershipSignal.removeEventListener("abort", onOwnershipAbort));
    this.orchestrator = new SessionOrchestrator(this);
    if (project.kernel.contour === "server") {
      suppressCacheDumpForSession(this.doc.root);
    }
    bindSessionCatalog(this.doc.root, project.effectiveCatalog);
    bindWorkspaceEnv(this.doc.root, project.workspaceEnv);
    bindSessionProjections(this.doc.root, project.kernel.projections);
    bindSessionMediaReaders(this.doc.root, {
      readBlob: project.kernel.blobs.readBytes,
      readVisual: (id) => project.kernel.visuals.read(this.sessionId, id),
      readAttachment: (id) => project.kernel.readAttachmentBytesSync(this.sessionId, id),
    });
    // The tools[] face is part of the cached prefix: cache the rendered scheme_repl inventory
    // per bound-tool stamp so mid-session churn stays out when tools match, while newly warmed
    // worker private MCP tools invalidate an empty initial render.
    let schemeReplText: string | undefined;
    let schemeReplStamp: string | undefined;
    bindCompletionFace(this.doc.root, {
      catalog: () => sessionCatalog(this.doc.root),
      liveDescription: (name) => {
        if (name !== SCHEME_REPL_TOOL_NAME) return undefined;
        const catalog = sessionCatalog(this.doc.root);
        if (catalog === undefined) return undefined;
        const stamp = catalog.catalogWireNames().join("\0");
        if (schemeReplText !== undefined && schemeReplStamp === stamp) return schemeReplText;
        schemeReplStamp = stamp;
        schemeReplText = schemeReplDescription(catalog, {
          connections: [],
          modelsUsage: {},
          hasModuleLoader: this.project.workspaceEnv?.readModuleFile != null,
        });
        return schemeReplText;
      },
    });
    this.ready = new Promise((resolve) => {
      this.#resolveReady = resolve;
    });
  }

  /**
   * Reclaim restored work and pin caller/worker replicas. Honor still waits
   * for {@link activate}.
   */
  async recover(): Promise<void> {
    if (this.coreFsm.recovered) return;
    if (this.#hydrated) {
      this.sessionRuntime.recover(
        { kind: "resume" },
        {
          catalog: this.project.effectiveCatalog,
          releaseCall: (call) =>
            completeCallExceptionally(
              call,
              {
                kernel: this.project.kernel,
                project: this.project,
                caller: this.doc.root,
              },
              "cancelled",
            ),
        },
      );
      runInAction(() => {
        this.#syncSkills();
        const resolved = resolvedTip(this.root.head, this.root.tip);
        if (this.root.tip !== resolved) this.root.tip = resolved;
      });
    }
    if (!this.#hydrated) this.sessionRuntime.recover();
    // A peer that cannot open (overload, corrupt image) must not block this session.
    for (const id of new Set([...namedWorkerIds(this.root), ...Object.values(this.root.agentCallbacks)])) {
      if (id === "" || id === this.sessionId) continue;
      try {
        await this.project.kernel.acquireSession(id);
      } catch (error) {
        fail(`recover peer ${id}`, error);
      }
    }
    await this.sessionRuntime.flush();
    this.coreFsm.recover("resume");
  }

  /** Recovered replica is interned; honor stays off until {@link activate}. */
  releaseReady(): void {
    this.#resolveReady();
  }

  /** Start expectation honor and session observers. Pins and recovery must already have run. */
  activate(): void {
    if (this.closed) {
      this.#resolveReady();
      return;
    }
    if (this.coreFsm.activated) {
      this.#resolveReady();
      return;
    }
    this.coreFsm.activate();
    this.sessionRuntime.activate();
    this.orchestrator.activate();
    this.#uiSlotsBag.add(
      this.kernel.behavior.directory.onCommit((owner) => {
        const parts = this.kernel.behavior.directory.parts(owner.id);
        if (parts.scope === "session" && parts.scopeId === this.sessionId) {
          void this.syncUiSlots();
        }
      }),
    );
    this.#uiSlotsBag.add(
      reaction(
        () => JSON.stringify(this.root.pluginState),
        () => {
          void this.syncUiSlots();
        },
      ),
    );
    if (
      this.root.statuslineLeft !== "" ||
      Object.keys(this.root.pluginState).length > 0 ||
      this.kernel.behavior.directory.sessionOwners(this.sessionId).length > 0
    ) {
      void this.syncUiSlots();
    }
    if (this.kernel.contour === "local" && this.project.kind === "local") {
      this.#statuslineBag.add(
        reaction(
          () => `${this.kernel.doc.root.statusline}\0${this.kernel.doc.root.statuslineRefresh}`,
          () => {
            this.#bindStatuslineClock();
            this.requestStatusline("attach");
          },
          { fireImmediately: true },
        ),
      );
      this.#ensureGitWatch();
      this.#statuslineBag.add(
        reaction(
          () => {
            const work = this.root.head?.doneWork;
            if (work == null || work.length === 0) return "";
            const last = work.at(-1);
            if (!(last instanceof SystemToolJob) || last.name !== SHELL_TOOL_NAME) return "";
            const command = last.args?.command;
            const isGit = this.project.workspaceEnv?.isGitShellCommand;
            if (isGit == null || typeof command !== "string" || !isGit(command)) return "";
            return last.uuid;
          },
          (uuid) => {
            if (uuid === "") return;
            this.#ensureGitWatch();
            this.requestStatusline("git");
          },
        ),
      );
    }
    this.#resolveReady();
  }

  /** Re-project declared `ui_slots` and `statusline_left` into the LiveShape table. */
  async syncUiSlots(): Promise<void> {
    if (this.closed || this.coreFsm.parked) return;
    try {
      await this.#uiSlotsIntent.run();
    } catch (error) {
      fail("ui slots sync", error);
    }
  }

  onBehaviorsAttached(): void {
    this.#behaviorsAttached = true;
    void this.syncUiSlots();
  }

  /** Coalesced silent left-slot refresh. `attach` / `git` always run; clocks match config. */
  requestStatusline(reason: "round" | "turn" | "interval" | "attach" | "git" = "attach"): void {
    if (this.closed || this.project.workspaceEnv?.runStatusline == null) return;
    const parsed = parseStatuslineRefresh(this.kernel.doc.root.statuslineRefresh);
    if (reason !== "attach" && reason !== "git" && reason !== parsed.kind) return;
    void this.#statuslineIntent.run();
  }

  #ensureGitWatch(): void {
    if (this.closed || this.#statuslineGitWatched) return;
    const watch = this.project.workspaceEnv?.watchStatusline;
    if (watch == null) return;
    const stop = watch(() => this.requestStatusline("git"));
    if (stop === undefined) return;
    this.#statuslineGitWatched = true;
    this.#statuslineBag.add(stop);
  }

  #bindStatuslineClock(): void {
    this.#statuslineClockBag.dispose();
    if (this.closed) return;
    const clockBag = new DisposableBag();
    this.#statuslineClockBag = clockBag;
    const parsed = parseStatuslineRefresh(this.kernel.doc.root.statuslineRefresh);
    if (parsed.kind === "interval") {
      const timer = setInterval(() => this.requestStatusline("interval"), parsed.ms);
      timer.unref();
      clockBag.add(() => clearInterval(timer));
      return;
    }
    clockBag.add(
      reaction(
        () => {
          const head = this.root.head;
          if (head == null) return "none";
          return parsed.kind === "turn"
            ? `${head.uuid}:${head.reducerExited}`
            : `${head.uuid}:${head.reducerExited}:${head.doneWork.length}`;
        },
        () => this.requestStatusline(parsed.kind),
      ),
    );
  }

  get kernel(): KernelDaemon {
    return this.project.kernel;
  }

  get root() {
    return this.doc.root;
  }

  /** Serialized with the door so a concurrent `turn` cannot twin-mint. */
  drainPromptQueue(): Promise<void> {
    return this.#serialize(async () => {
      if (this.closed || this.coreFsm.parked || this.root.promptQueue.length === 0) return;
      if (this.root.findRunningTurn() != null || this.root.kvs.connection.trim() === "") return;
      await this.sessionRuntime.drain(this.#commandHost());
    });
  }

  /** Serialized with the door so a notice wake cannot twin-mint beside a user turn. */
  drainPendingNotices(): Promise<void> {
    return this.#serialize(async () => {
      if (this.closed || this.coreFsm.parked || this.root.pendingNotices.length === 0) return;
      if (this.root.findRunningTurn() != null || this.root.promptQueue.length > 0) return;
      const head = this.root.head;
      if (head == null || !isAtTip(head, this.root.tip)) return;
      if (this.root.kvs.connection.trim() === "") return;
      await this.sessionRuntime.drainNotices(this.#commandHost());
    });
  }

  /** Standing constitution + product system prompt + bot instructions + workspace instruction files. */
  #constitution() {
    const parts: string[] = [HARNESS_CONSTITUTION];
    const productPrompt = this.kernel.resolveSystemPrompt({
      connectionId: this.root.kvs.connection,
      model: this.root.kvs.model,
    });
    if (productPrompt !== "") {
      parts.push(productPrompt);
    }
    const agentInstructions = this.root.agent.spec.instructions.trim();
    if (agentInstructions !== "" && agentInstructions !== HARNESS_CONSTITUTION.trim()) {
      parts.push(agentInstructions);
    }
    const sources = this.project.workspaceEnv?.loadInstructions?.() ?? [];
    for (const source of sources) {
      parts.push(`Instructions from ${source.path}:\n${source.text}`);
    }
    return asSystemPrompt(parts.join("\n\n"));
  }

  /** R1: kernel config layered with session kv; kv may only shorten retention. */
  #retentionJson(): string {
    return turnRetentionJson(this.kernel.doc.root.contextRetentionJson, this.root.kvs);
  }

  /**
   * The env facts for the system prompt. `Mode` rides here, not as a live line, so it
   * enters the cached prefix at turn boundaries only and a mid-turn change cannot move it.
   */
  #sessionEnv(): Record<string, string> {
    const env = this.project.workspaceEnv?.captureEnv?.() ?? {};
    return this.root.mode === "" ? env : { Mode: this.root.mode, ...env };
  }

  /** Persist a human ask/ack answer immediately instead of waiting for the debounced patch timer. */
  #flushAnsweredSession(sessionId: string): void {
    const targetDoc = sessionId === this.sessionId ? this.doc : this.kernel.sessionDoc(sessionId);
    if (targetDoc != null) {
      void this.kernel.flushSession(targetDoc).catch((error: unknown) => fail("session flush", error));
    }
    if (targetDoc !== this.doc) {
      void this.kernel.flushSession(this.doc).catch((error: unknown) => fail("session flush", error));
    }
  }

  #commandHost(): SessionCommandHost {
    return {
      session: this.root,
      constitution: this.#constitution(),
      env: () => this.#sessionEnv(),
      toolsFor: (tail) => this.#toolsDefinitionFor(tail),
      retentionJson: () => this.#retentionJson(),
      queuedVerbs: () => this.#queuedVerbs(),
      expandSkill: (prompt, skills, verbs) => {
        const readSource = (location: string): string | null => {
          if (location.startsWith("plugin://")) return this.kernel.readPluginSkillSource(location);
          if (this.kernel.contour === "server") return this.kernel.readServerSkillSource(location);
          try {
            // Discovered skill paths come from workspace/home SKILL.md entries on local contour.
            // eslint-disable-next-line security/detect-non-literal-fs-filename
            return readFileSync(location, "utf8");
          } catch {
            return null;
          }
        };
        const expanded = expandSkillPrompt(prompt, skills, verbs, readSource);
        return {
          prompt: asUserPrompt(expanded.prompt),
          derived: expanded.derived == null ? null : asUserPrompt(expanded.derived),
        };
      },
      syncSkills: () => this.#syncSkills(),
      applyBotNotice: (turn) => applyPendingBotNotice(this.root, turn),
      restorePluginState: () => this.restorePluginState(),
      cancelOwned: (turn) => this.orchestrator.cancelOwned(turn),
      skipBackoff: (completion) => {
        const actor = this.orchestrator.actorOf(completion);
        if (actor instanceof OpenAiCompatActor) actor.skipBackoff();
      },
      loadTurn: (id) => {
        try {
          const loaded = this.doc.loadEntity(id) ?? this.#seenTurns.get(id);
          return loaded instanceof SessionTurn ? loaded : undefined;
        } catch {
          return undefined;
        }
      },
      rename: (title) => this.#applyRename(title),
      log: (message) => step(message),
      compactKeepTurns: () => this.kernel.doc.root.compactKeepTurns,
      closed: !this.interpreting,
    };
  }

  /** A second project must not wrap a live daemon. Live eval hold still counts; on-wire MCP hold does not. */
  get interpreting(): boolean {
    return this.coreFsm.activated && !this.closed && (!this.coreFsm.parked || this.orchestrator.holdingEval);
  }

  override get closed(): boolean {
    return super.closed || this.#parkDropped;
  }

  override accept(
    socket: Duplex,
    request: IncomingMessage,
    head: Buffer,
    wss: WebSocketServer,
    options?: AcceptOptions,
  ): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    if (options?.client === true) {
      const parsedUrl = new URL(request.url ?? "/", "http://harness.local");
      if (parsedUrl.searchParams.get("peek") !== "1") {
        const release = this.kernel.retainSessionSeat(this.sessionId);
        if (socket.destroyed) {
          release();
        } else {
          socket.once("close", release);
        }
      }
    }
    acceptPlane(socket, request, head, wss, (plane, connectionId) =>
      attachPlane({
        socket: plane,
        connectionId,
        laneHub: this.kernel.laneHub,
        room: this.#room,
        authorizeSubscribe: this.#authorizePlaneSubscribe,
      }),
    );
  }

  readonly #authorizePlaneSubscribe = (frame: ShapeSubscribeFrame): ShapeSubscribeFrame | null => {
    const base = this.kernel.authorizePlaneSubscribe(frame);
    if (base === null) return null;
    const allowedIds = new Set([this.sessionId, ...namedWorkerIds(this.root)]);
    switch (base.lane) {
      case "session_nodes":
        return allowedIds.has(base.params.sessionId) ? base : null;
      case "ui_slots":
        return allowedIds.has(base.params.sessionId) ? base : null;
      case "child_sessions":
        return allowedIds.has(base.params.parentSessionId) ? base : null;
      case "pending_approvals":
        if (base.params.sessionId === undefined) {
          return { ...base, params: { ...base.params, sessionId: this.sessionId } };
        }
        return allowedIds.has(base.params.sessionId) ? base : null;
      case "grants": {
        if (base.params.scope !== undefined && base.params.scope !== "session") return null;
        const targetSessionId = base.params.sessionId ?? this.sessionId;
        if (!allowedIds.has(targetSessionId)) return null;
        return {
          ...base,
          params: {
            ...base.params,
            scope: "session",
            sessionId: targetSessionId,
          },
        };
      }
      case "kernel_meta":
      case "projects":
      case "connections":
      case "scope_nodes":
      case "active_sessions":
      case "recent_sessions":
      case "scm_resources":
        return null;
    }
  };

  /**
   * Drop interpretation; keep intern and the SessionRoot. Re-bootstrap is
   * `project.session(id)` wrapping this document — do not mint a twin.
   *
   * On-wire MCP and live eval bags keep this daemon registered until that
   * honor settles. Drop earlier and attach wraps a second honor on the same
   * root — a second `tools/call` would hide whether the mutation landed.
   */
  park(): Promise<void> {
    if (this.#parkDropped) return Promise.resolve();
    if (this.#parkWait != null) return this.#parkWait;
    if (this.coreFsm.parked) return Promise.resolve();
    this.#resolveReady();
    this.#statuslineBag.dispose();
    this.#uiSlotsBag.dispose();
    this.kernel.dropReservation(this.sessionId);
    this.coreFsm.park("host_park");
    const honor = this.orchestrator.park();
    const keep = this.kernel.graphEligibleSessionIds();
    const workers: SessionDaemon[] = [];
    for (const id of namedWorkerIds(this.root)) {
      const worker = this.kernel.liveSession(id);
      if (worker == null || keep.has(id)) continue;
      const spec = worker.root.agent.spec;
      if (spec.recipeScope === "session" || spec instanceof AskAgentSpec) workers.push(worker);
    }
    if (!this.orchestrator.holding) {
      this.sessionRuntime.park();
      this.#dropParked();
      for (const worker of workers) void worker.park();
      this.#parkWait = honor;
      return honor;
    }
    // eslint-disable-next-line promise/always-return
    const wait = honor.then(async () => {
      this.sessionRuntime.park();
      this.#dropParked();
      await Promise.all(workers.map((worker) => worker.park()));
    });
    this.#parkWait = wait;
    return wait;
  }

  #dropParked(): void {
    if (this.#parkDropped) return;
    this.#parkDropped = true;
    this.#dropBag.dispose();
    this.#seenTurns.clear();
    this.coreFsm.dispose();
    this.project.dropReadySession(this.sessionId, this);
    runInAction(() => {
      delete this.project.sessions[this.sessionId];
    });
    this.kernel.dropDaemon(this.sessionId);
    this.#runtimeDispose ??= this.sessionRuntime[Symbol.asyncDispose]();
  }

  protected override async disposeAsync(): Promise<void> {
    await this.park();
    await (this.#runtimeDispose ?? this.sessionRuntime[Symbol.asyncDispose]());
    await this.project.notifySessionDispose(this.sessionId);
    await super.disposeAsync();
  }

  protected override disposeSync(): void {
    void this.park();
    void this.project.notifySessionDispose(this.sessionId);
    super.disposeSync();
  }

  /** Persist failed: do not leave a runnable turn or acknowledge admission. */
  #abandonAdmission(
    turn: SessionTurn,
    previousHead: SessionTurn | null,
    previousTip: SessionTurn | null,
    requestId: string,
  ): void {
    try {
      turn.cancelRequested = true;
      this.root.cancelledEvalRequests[requestId] = "1";
    } catch {
      /* persist of the cancel record may be the same failure */
    }
    try {
      this.orchestrator.cancelOwned(turn);
    } catch {
      try {
        settleCancelledTurn(turn, this.kernel.catalog, (call) =>
          completeCallExceptionally(
            call,
            {
              kernel: this.kernel,
              project: this.project,
              caller: this.root,
            },
            "cancelled",
          ),
        );
      } catch {
        /* in-memory bits may already be sealed */
      }
    }
    if (this.root.head === turn) {
      try {
        this.root.head = previousHead;
        this.root.tip = previousTip;
      } catch {
        /* in-memory cancel is the admission failure */
      }
    }
  }

  async #resolveAttachments(refs: readonly { readonly id: string }[]): Promise<UserAttachmentIdentity[]> {
    const resolved: UserAttachmentIdentity[] = [];
    const seen = new Set<string>();
    for (const ref of refs) {
      const id = ref.id.trim();
      if (id === "" || seen.has(id)) continue;
      seen.add(id);
      const local = this.root.findSeatedOrStagedAttachment(id);
      if (local !== null) {
        resolved.push(local);
        continue;
      }
      if (this.kernel.attachmentHost !== undefined) {
        const hosted = await this.kernel.attachmentHost.resolveAttachment(this.sessionId, id);
        if (hosted !== null) {
          resolved.push(hosted);
          continue;
        }
      }
      throw rpcBadRequest(`unknown attachment: ${id}`);
    }
    return resolved;
  }

  async #seatVisuals(
    visuals: readonly { readonly mime: string; readonly bytesBase64: string; readonly sourcePath?: string }[],
  ): Promise<UserVisualIdentity[]> {
    const fitted: FittedVisual[] = [];
    for (const visual of visuals) {
      const bytes = decodeVisualBytes(visual.bytesBase64);
      if (bytes == null) throw rpcBadRequest("the picture could not be read");
      const fit = await fitVisual(
        { mime: visual.mime, bytes, sourcePath: visual.sourcePath },
        this.kernel.imageProcessor,
      );
      if (!fit.ok) throw rpcBadRequest(fit.reason);
      fitted.push(fit);
    }
    return fitted.map((fit) => {
      const sha256 = createHash("sha256").update(fit.bytes).digest("hex");
      const id = formatBlobVisualId(sha256, randomUUID().slice(0, 8));
      this.kernel.visuals.write(this.sessionId, id, fit.bytes, fit.mime);
      this.kernel.recordSessionBlob(this.sessionId, sha256, fit.bytes.byteLength);
      return {
        id,
        mime: fit.mime,
        width: fit.width,
        height: fit.height,
        resizedFrom: fit.resizedFrom,
        sourcePath: fit.sourcePath,
      };
    });
  }

  /**
   * Session plugin state follows the head: the logs the nearest turn recorded
   * when it ended, or none. Project and global state do not move.
   */
  restorePluginState(): void {
    const snapshot = pluginStateSnapshotFromHead(this.root.head);
    this.kernel.runInStoreContext(() => {
      runInAction(() => {
        restoreSessionPluginState({
          directory: this.kernel.behavior.directory,
          sessionId: this.sessionId,
          session: this.root,
          snapshot,
        });
      });
    });
    void this.syncUiSlots();
  }

  #serialize<T>(run: () => T | Promise<T>): Promise<T> {
    const next = this.#actionChain.then(run, run);
    this.#actionChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  #clientAllowedGrantScopes(isClient: boolean): readonly GrantScope[] | undefined {
    return isClient ? (this.kernel.allowedGrantScopes ?? (["session"] as const)) : this.kernel.allowedGrantScopes;
  }

  #answerEnv(prefix: "g" | "a", isClient: boolean) {
    const bot = scopes.get(this.root).botName();
    const allowedScopes = this.#clientAllowedGrantScopes(isClient);
    return {
      now: () => Date.now(),
      newId: () => `${prefix}-${randomUUID().slice(0, 12)}`,
      promptTtl: promptTtlOf(this.root.authorizationUserJson),
      persist: (row: GrantRow) => this.kernel.addPersistentGrant(row),
      ...(bot === undefined ? {} : { bot }),
      ...(allowedScopes === undefined ? {} : { allowedScopes }),
      ...(isClient ? { forbidWiden: true, forbidPersist: true } : {}),
    };
  }

  #mcpConnectionIds(): string[] {
    const ids = new Set<string>();
    const kvs = this.root.kvs;
    for (const [id, spec] of Object.entries(this.kernel.doc.root.connections)) {
      if (isPrivatePluginConnection(id)) continue;
      if (spec == null || !isMcpDriver(spec.driver.abilityClaim)) continue;
      if (spec.configuration.enabled === false) continue;
      if ((kvs[`mcp-disabled:${id}`] ?? "") !== "") continue;
      ids.add(id);
    }
    const recipeName = this.root.agent.spec.name;
    if (recipeName !== "" && !this.project.globalHost) {
      const privateIds = privateMcpConnectionKeysForBot(
        this.project.effectiveCatalog.pluginInstall,
        this.root.path,
        recipeName,
      );
      for (const id of privateIds) {
        const spec = this.kernel.doc.root.connections[id];
        if (spec == null) continue;
        if (!isMcpDriver(spec.driver.abilityClaim)) continue;
        if (spec.configuration.enabled === false) continue;
        ids.add(id);
      }
    }
    return [...ids].sort();
  }

  #computeMcpCatalogStamp(catalog: KernelToolCatalog, mcpIds: ReadonlySet<string>): string {
    const out: string[] = [];
    for (const entry of catalog.catalogEntries()) {
      if (entry.source.kind === "connection" && mcpIds.has(entry.source.connectionKey)) {
        out.push(`${entry.source.connectionKey}\0${entry.wireName}`);
      }
    }
    return out.sort().join("\n");
  }

  /**
   * Warm enabled MCP connections before snapshotting turn tools (or delivering an inbound
   * worker request) so the very first turn already sees their tools inside `scheme_repl`.
   * Bounded so an unreachable external MCP never blocks turn admission indefinitely.
   */
  warmMcpConnections(timeoutMs = 5_000): Promise<void> {
    return this.#warmMcpConnections(timeoutMs);
  }

  async #warmMcpConnections(timeoutMs = 5_000): Promise<void> {
    if (this.closed || this.coreFsm.parked) return;
    const ids = this.#mcpConnectionIds().filter((id) => this.kernel.doc.root.connections[id] != null);
    if (ids.length === 0) return;
    const timerBag = new DisposableBag();
    try {
      await Promise.race([
        Promise.allSettled(ids.map((id) => this.orchestrator.ensure(id))),
        new Promise<void>((resolve) => {
          timerBag.setTimeout(resolve, timeoutMs, { unref: true });
        }),
      ]);
    } finally {
      timerBag.dispose();
    }
  }

  /** Size of this session's stored SQLite rows; 0 before it is first written. */
  #imageBytes(): number {
    return this.kernel.sessionStoredBytes(this.sessionId);
  }

  #applyRename(title: string): { ok: true; title: string } {
    const trimmed = title.trim();
    runInAction(() => {
      this.root.manualTitle = trimmed === "" ? "" : clampChars(trimmed, SESSION_TITLE_MAX_CHARS);
    });
    step(`rename ${this.root.manualTitle === "" ? "--auto" : this.root.manualTitle}`);
    return { ok: true as const, title: this.root.title };
  }

  #queuedVerbs(): Set<string> {
    const verbs = new Set<string>(HOST_QUEUE_VERBS);
    for (const [key, spec] of Object.entries(this.kernel.doc.root.commands)) {
      if (key !== "") verbs.add(key);
      if (spec == null) continue;
      if (spec.verb !== "") verbs.add(spec.verb);
      for (const alias of spec.aliases) {
        if (alias !== "") verbs.add(alias);
      }
    }
    return verbs;
  }

  /**
   * First turn always snapshots. Later turns snapshot when the tail asked
   * (`reloadTools`, compact), kernel MCP ids or discovered MCP tools drifted
   * from the frozen set, or the session tool blocklist changed.
   */
  #toolsDefinitionFor(tail: SessionSystemPrompt | SessionTurn | null): RegisteredToolsSet | null {
    const stamp = mcpToolListStamp(this.root.toolBlocklist);
    const behavior = this.#behaviorToolStamp();
    const mcpIdList = this.#mcpConnectionIds();
    const mcpIds = new Set(mcpIdList);
    const catalog = sessionCatalog(this.root) ?? this.kernel.catalog;
    const mcpCatalog = this.#computeMcpCatalogStamp(catalog, mcpIds);
    if (
      tail instanceof SessionTurn &&
      !tail.reloadTools &&
      mcpConnectionsEqual(tail.tools.mcpConnections, mcpIdList) &&
      this.#mcpBlockStamp === stamp &&
      this.#mcpCatalogStamp === mcpCatalog &&
      this.#behaviorStamp === behavior
    ) {
      return null;
    }
    this.#mcpBlockStamp = stamp;
    this.#mcpCatalogStamp = mcpCatalog;
    this.#behaviorStamp = behavior;
    const kernelRoot = this.kernel.doc.root;
    const connections: CompletionFace[] = [];
    for (const [id, spec] of Object.entries(kernelRoot.connections)) {
      if (!spec?.driver.abilityClaim.includes("completion")) continue;
      connections.push({ id, models: liveModelsOf(spec) });
    }
    const catalogText = schemeReplDescription(catalog, {
      connections,
      modelsUsage: kernelRoot.modelsUsage,
      hasModuleLoader: this.project.workspaceEnv?.readModuleFile != null,
    });
    return new RegisteredToolsSet({
      entries: catalog
        .catalogEntries()
        .filter((entry) => entry.representation === "tool" || entry.representation === "both")
        .filter((entry) => entry.source.kind !== "connection" || mcpIds.has(entry.source.connectionKey))
        .map(
          (entry) =>
            new ToolSpec({
              name: entry.wireName,
              description: entry.wireName === SCHEME_REPL_TOOL_NAME ? catalogText : entry.description,
              argsJson: JSON.stringify(entry.parameters),
              mutates: entry.class === "write",
            }),
        ),
      mcpConnections: mcpIdList,
      addendum: catalog.TOOLS_SYSTEM_ADDENDUM,
    });
  }

  #behaviorToolStamp(): string {
    const entries = behaviorEntriesOf(this.root);
    return entries.length === 0
      ? ""
      : JSON.stringify(entries.map((entry) => [entry.wireName, entry.description, entry.parameters]));
  }

  /** Behavior attaches after the turn is minted. Re-freeze when its tools moved. */
  syncBehaviorTools(turn: SessionTurn): void {
    if (this.#behaviorToolStamp() === this.#behaviorStamp) return;
    const tools = this.#toolsDefinitionFor(null);
    runInAction(() => {
      turn.toolsDefinition = tools;
    });
  }

  /**
   * Named scope writes that bag only. Session kv-set stays on the session
   * unless `remember` — `/model` and `/connect` pass it so `model` and
   * `connection` also land on project and kernel. A bare session write
   * (subagent, `--model`, `--connection`) does not. Other keys still
   * write through. Session kv-clear stays session-local so a clear cannot
   * reveal (or erase) a parent bag.
   */
  #write(
    scope: "session" | "project" | "kernel",
    proposals: readonly KvProposal[],
    remember = false,
    writeThrough = true,
  ): void {
    if (scope === "kernel") {
      this.kernel.writeKvs(proposals);
      this.#stampModelUsage("kernel", this.kernel.doc.root.kvs, proposals);
      return;
    }
    if (scope === "project") {
      this.project.writeKvs(proposals);
      this.#stampModelUsage("project", this.project.root.kvs, proposals);
      return;
    }
    this.root.applyKvs(proposals);
    if (!writeThrough) return;
    const assigned = proposals.filter((proposal) => proposal.form === "kv-set");
    if (assigned.length === 0) return;
    const projected = remember ? assigned : assigned.filter((proposal) => !isSessionLocalKvKey(proposal.key));
    if (projected.length === 0) return;
    this.project.writeKvs(projected);
    this.kernel.writeKvs(projected);
    if (remember) this.#stampModelUsage("session", this.root.kvs, projected);
  }

  #stampModelUsage(
    scope: "session" | "project" | "kernel",
    bag: Record<string, string>,
    proposals: readonly KvProposal[],
  ): void {
    const assigned = proposals.filter((proposal) => proposal.form === "kv-set");
    const modelSet = assigned.find((proposal) => proposal.key === "model");
    if (modelSet == null || modelSet.value.trim() === "") return;
    const connSet = assigned.find((proposal) => proposal.key === "connection");
    const connection = (connSet?.value ?? bag.connection ?? "").trim();
    if (connection === "") return;
    // Global recency; also the kernel last-used index.
    this.kernel.rememberModelChoice(connection, modelSet.value);
    // Per-connection last-used mirrors the remembered kv write.
    if (scope === "session") {
      this.root.stampLastUsedConnectionModel(connection, modelSet.value);
      this.project.rememberModelChoice(connection, modelSet.value);
    } else if (scope === "project") {
      this.project.rememberModelChoice(connection, modelSet.value);
    }
  }

  syncSkills(): void {
    this.#syncSkills();
  }

  #syncSkills(): void {
    const reserved = this.#queuedVerbs();
    const baseSkills =
      this.kernel.contour === "server"
        ? this.kernel.listServerSkills(this.project.path, reserved).map(({ name, description, location, invoke }) => ({
            name,
            description,
            location,
            invoke,
          }))
        : this.project.kind === "local"
          ? discoverProjectSkills(this.root.path, skillsHome(), reserved)
          : [];
    const pluginSkills = this.kernel.listPluginSkills(
      this.project.doc?.root.pluginsConfigured ? this.project.effectiveEnabledPlugins : undefined,
    );
    const next = pluginSkills.length === 0 ? baseSkills : qualifySkills([...baseSkills, ...pluginSkills], reserved);
    const current = this.root.skills;
    if (
      current.length === next.length &&
      current.every(
        (row, i) =>
          row.name === next[i]!.name &&
          row.description === next[i]!.description &&
          row.location === next[i]!.location &&
          (row.invoke === "" ? row.name : row.invoke) === next[i]!.invoke,
      )
    ) {
      return;
    }
    this.root.replaceSkills(next);
  }

  /**
   * Session assignment plus last-choice write-through onto project and
   * kernel — same backing as session kv-set, not a kv key. `eval` overlays
   * the turn and does not call this. Attach does not re-seed.
   */
  #writeDefaultPermissionMode(policy: "manual" | "auto" | "yolo"): void {
    this.root.writeChoicePermissionMode(policy);
    this.project.writeDefaultPermissionMode(policy);
    this.kernel.writeDefaultPermissionMode(policy);
  }
}

function inputPromptDigest(prompt: string): string {
  return `sha256:${createHash("sha256").update(prompt).digest("hex")}`;
}

function seatedVisual(head: SessionTurn | null, id: string): UserVisualIdentity | null {
  const seen = new Set<SessionTurn>();
  let cell: SessionTurn | null = head;
  while (cell != null && !seen.has(cell)) {
    seen.add(cell);
    const visual = cell.visuals.find((item) => item.id === id);
    if (visual !== undefined) return visual;
    const tail = cell.turnTail;
    cell = tail instanceof SessionTurn ? tail : null;
  }
  return null;
}
