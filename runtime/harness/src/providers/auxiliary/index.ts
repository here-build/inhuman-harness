/**
 * Auxiliary inference providers (`embedding` + calibrated `decision`):
 * 1. `local-ml` (`PRODUCT_PROVIDERS` only): native `safetensors` on Metal/CUDA via managed `uv` worker,
 *    supporting HuggingFace auto-download (guarded by the 4 GiB disk floor) or existing local directory path.
 * 2. `auxiliary-api` (`PRODUCT_PROVIDERS` + `SERVER_PROVIDERS`): remote `vLLM` / OpenAI-compatible HTTP
 *    endpoint with optional API token and automatic model selection when `/models` returns a single model.
 */
import { homedir } from "node:os";
import { join } from "node:path";

import { ConnectionMiss, ExpectationDriver, type ExpectationActor } from "@inhuman.tools/harness-model/expectations/driver";
import { fail } from "@inhuman.tools/harness-commons/diagnostics";
import {
  decideChoiceQuestion,
  decideYesnoQuestion,
  extractDecideChoiceResult,
  extractDecideYesnoResult,
  parseProviderRegistration,
  PROVIDER_SDK_CONTRACT,
  type CapabilityKind,
  type ConnectionDecideChoiceRequest,
  type ConnectionDecideYesnoRequest,
  type ConnectionDecisionRequest,
  type ConnectionEmbedRequest,
  type DecideChoiceResult,
  type DecideYesnoResult,
  type DecisionCapabilities,
  type DecisionResult,
  type EmbedResult,
} from "@inhuman.tools/turn/provider-sdk";
import { observable, runInAction } from "mobx";
import { z } from "zod";

import {
  callDecisionsEndpoint,
  callEmbeddingsEndpoint,
  downloadHuggingFaceModel,
  formatTextForEmbedding,
  LocalMlWorkerHost,
  preflightLocalModelInstall,
  probeDecisionCapabilities,
  probeEndpointModels,
  resolveKnownDecisionCapabilities,
  resolveManagedModelDir,
  validateLocalModelPath,
} from "../../auxiliary-models/index.js";
import {
  asAdoptString,
  type AdoptCallback,
  type DriverAdoptArgs,
  type DriverAdoptBags,
} from "../openai-compat/adopt.js";
import { nameFromBaseUrl } from "../openai-compat/presence.js";
import { currentEgressPolicy, publicHttpUrl } from "../ssrf.js";

export const LOCAL_ML_DRIVER_NAME = "local-ml" as const;
export const AUXILIARY_API_DRIVER_NAME = "auxiliary-api" as const;
export const AUXILIARY_API_SERVER_DRIVER_NAME = "auxiliary-api" as const;

const localMlConfigSchema = z.object({
  enabled: z.boolean().optional(),
  source: z.enum(["hf", "path"]).default("hf"),
  role: z.enum(["embedding", "decision", "both"]).default("both"),
  model: z.string().default(""),
  localPath: z.string().default(""),
  modelsRoot: z.string().default(""),
  runtimeRoot: z.string().default(""),
});

type LocalMlConfig = z.output<typeof localMlConfigSchema>;

const localMlSecretsSchema = z.object({
  hfToken: z.string().optional(),
});

const sharedWorkerHosts = new Map<string, LocalMlWorkerHost>();

function workerHostFor(runtimeRoot: string): LocalMlWorkerHost {
  let host = sharedWorkerHosts.get(runtimeRoot);
  if (host === undefined) {
    host = new LocalMlWorkerHost(runtimeRoot);
    sharedWorkerHosts.set(runtimeRoot, host);
  }
  return host;
}

/** Mirrored onto `spec.live.download` by the intern reaction; the UI renders it as progress. */
export type LocalMlDownloadState = {
  readonly phase: "downloading" | "ready" | "error";
  readonly completedBytes: number;
  readonly totalBytes: number;
  readonly currentFile: string;
  readonly error?: string;
};

export class LocalMlDriverConnection extends ExpectationDriver<never, LocalMlConfig> {
  static override configurationSchema = localMlConfigSchema;
  static override secretsSchema = localMlSecretsSchema;
  static override configurationLabel = LOCAL_ML_DRIVER_NAME;
  @observable.shallow override accessor state: {
    models: string[];
    modelNames: Record<string, string>;
    download?: LocalMlDownloadState;
  } = { models: [], modelNames: {} };

  static async adopt(args: DriverAdoptArgs, callback: AdoptCallback): Promise<DriverAdoptBags> {
    const settings: Record<string, unknown> = { ...(args.settings ?? {}) };
    let source = asAdoptString(settings.source);
    if (source !== "hf" && source !== "path") {
      const picked = await callback({
        kind: "input",
        title: "Local model source",
        description:
          'Enter "hf" to download official safetensors from HuggingFace, or "path" to use an existing local folder (default: hf).',
      });
      const raw = picked.kind === "text" ? picked.input.trim().toLowerCase() : "";
      source = raw === "path" ? "path" : "hf";
    }
    settings.source = source;

    const defaultHome = join(homedir(), ".harness");
    const modelsRoot = asAdoptString(settings.modelsRoot) || join(defaultHome, "models");
    const runtimeRoot = asAdoptString(settings.runtimeRoot) || join(defaultHome, "runtimes", "ml");
    settings.modelsRoot = modelsRoot;
    settings.runtimeRoot = runtimeRoot;

    const secrets: Record<string, string> = {};
    const givenToken = asAdoptString(args.secrets?.hfToken);
    if (givenToken !== "") secrets.hfToken = givenToken;

    if (source === "path") {
      let localPath = asAdoptString(settings.localPath);
      if (localPath === "") {
        const ans = await callback({
          kind: "input",
          title: "Local model directory",
          description: "Path to folder containing config.json and *.safetensors",
        });
        localPath = ans.kind === "text" ? ans.input.trim() : "";
      }
      const valid = validateLocalModelPath(localPath);
      if (!valid.ok) throw new Error(valid.message);
      const check = await preflightLocalModelInstall({
        modelsRoot,
        runtimeRoot,
        repoIds: [],
      });
      if (!check.ok) throw new Error(check.message);
      settings.localPath = valid.resolvedPath;
      settings.model = asAdoptString(settings.model) || valid.resolvedPath;
      return {
        name: (args.name ?? "").trim() || "local-ml",
        settings,
        secrets,
      };
    }

    let repoId = asAdoptString(settings.model);
    if (repoId === "") {
      const ans = await callback({
        kind: "input",
        title: "HuggingFace repository ID",
        description: "Example: ai-forever/FRIDA-Decisions-V2-1.8B or Qwen/Qwen3-Embedding-8B",
      });
      repoId = ans.kind === "text" ? ans.input.trim() : "";
    }
    if (repoId === "") throw new Error("HuggingFace repository ID is required");

    const check = await preflightLocalModelInstall({
      modelsRoot,
      runtimeRoot,
      repoIds: [repoId],
      token: secrets.hfToken,
      signal: args.signal,
    });
    if (!check.ok) throw new Error(check.message);

    // Weights download in the background after the connection is adopted; holding
    // the create RPC open for a multi-GB transfer outlives every HTTP/flow timeout.
    settings.model = repoId;
    settings.localPath = resolveManagedModelDir(modelsRoot, repoId);
    return {
      name: (args.name ?? "").trim() || repoId.split("/").pop() || "local-ml",
      settings,
      secrets,
    };
  }

  /** Test seam for the background weights download (mirrors `probeFetch` on the API driver). */
  static downloadFetch: typeof fetch = fetch;

  override async bootstrap(): Promise<void> {
    const model = this.settings.model.trim();
    const models = model === "" ? [] : [model];
    const modelNames = model === "" ? {} : { [model]: model };
    if (this.settings.source === "path") {
      const valid = validateLocalModelPath(this.settings.localPath);
      if (!valid.ok) throw new Error(valid.message);
      runInAction(() => {
        this.state = {
          models,
          modelNames,
          download: { phase: "ready", completedBytes: 0, totalBytes: 0, currentFile: "" },
        };
      });
      return;
    }
    runInAction(() => {
      this.state = {
        models,
        modelNames,
        download: { phase: "downloading", completedBytes: 0, totalBytes: 0, currentFile: "" },
      };
    });
    void this.#downloadWeights();
  }

  #modelsRoot(): string {
    return this.settings.modelsRoot.trim() || join(homedir(), ".harness", "models");
  }

  async #downloadWeights(): Promise<void> {
    const repoId = this.settings.model.trim();
    const cls = this.constructor as typeof LocalMlDriverConnection;
    const token = this.secrets.get("hfToken");
    try {
      await downloadHuggingFaceModel({
        repoId,
        modelsRoot: this.#modelsRoot(),
        token: typeof token === "string" && token.trim() !== "" ? token.trim() : undefined,
        fetchImpl: cls.downloadFetch,
        onProgress: (event) => {
          runInAction(() => {
            this.state = {
              ...this.state,
              download: {
                phase: "downloading",
                completedBytes: event.completedBytes,
                totalBytes: event.totalBytes,
                currentFile: event.currentFile,
              },
            };
          });
        },
      });
      runInAction(() => {
        const prev = this.state.download;
        this.state = {
          ...this.state,
          download: {
            phase: "ready",
            completedBytes: prev?.totalBytes ?? 0,
            totalBytes: prev?.totalBytes ?? 0,
            currentFile: "",
          },
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fail(`local-ml download ${repoId}`, error);
      runInAction(() => {
        const prev = this.state.download;
        this.state = {
          ...this.state,
          download: {
            phase: "error",
            completedBytes: prev?.completedBytes ?? 0,
            totalBytes: prev?.totalBytes ?? 0,
            currentFile: prev?.currentFile ?? "",
            error: message,
          },
        };
      });
    }
  }

  /** embed/decide refuse while weights are incomplete so callers take their fallback path. */
  #assertWeightsReady(): void {
    const download = this.state.download;
    if (download === undefined || download.phase === "ready") return;
    if (download.phase === "error") {
      throw new Error(
        `LOCAL_ML_MODEL_UNAVAILABLE: weights for ${this.settings.model} failed to download: ${download.error ?? "unknown error"}. Retry from Settings → Connections.`,
      );
    }
    const percent =
      download.totalBytes > 0 ? Math.floor((download.completedBytes / download.totalBytes) * 100) : 0;
    throw new Error(
      `LOCAL_ML_MODEL_DOWNLOADING: weights for ${this.settings.model} are still downloading (${percent}%). Try again after the download completes.`,
    );
  }

  protected override resolve(): ExpectationActor<never> {
    throw new Error("local-ml executes via embed() / decide()");
  }

  #resolveModelPath(requestedModel: string): string {
    if (this.settings.source === "path" && this.settings.localPath.trim() !== "") {
      return this.settings.localPath.trim();
    }
    if (this.settings.localPath.trim() !== "" && (requestedModel === "" || requestedModel === this.settings.model)) {
      return this.settings.localPath.trim();
    }
    const defaultHome = join(homedir(), ".harness");
    const modelsRoot = this.settings.modelsRoot.trim() || join(defaultHome, "models");
    return resolveManagedModelDir(modelsRoot, requestedModel || this.settings.model);
  }

  #runtimeRoot(): string {
    const defaultHome = join(homedir(), ".harness");
    return this.settings.runtimeRoot.trim() || join(defaultHome, "runtimes", "ml");
  }

  async embed(req: ConnectionEmbedRequest): Promise<EmbedResult> {
    this.#assertWeightsReady();
    const host = workerHostFor(this.#runtimeRoot());
    const baseUrl = await host.ensureStarted();
    const modelId = req.model || this.settings.model;
    const modelPath = this.#resolveModelPath(modelId);
    const formattedInputs = req.inputs.map((text) => formatTextForEmbedding(modelId, text, req.purpose ?? "document"));
    const out = await callEmbeddingsEndpoint({
      baseUrl,
      apiKey: host.token ?? undefined,
      model: modelPath,
      inputs: formattedInputs,
      purpose: req.purpose,
      dimensions: req.dimensions,
      applyModelFormatting: false,
      signal: req.signal,
    });
    return {
      ...out,
      model: modelId,
    };
  }

  async decide(req: ConnectionDecisionRequest): Promise<DecisionResult> {
    this.#assertWeightsReady();
    const host = workerHostFor(this.#runtimeRoot());
    const baseUrl = await host.ensureStarted();
    const modelId = req.model || this.settings.model;
    const modelPath = this.#resolveModelPath(modelId);
    const out = await callDecisionsEndpoint({
      baseUrl,
      apiKey: host.token ?? undefined,
      model: modelPath,
      state: req.state,
      images: req.images,
      questions: req.questions,
      signal: req.signal,
    });
    return {
      answers: out.answers,
      model: modelId,
    };
  }

  async decideChoice(req: ConnectionDecideChoiceRequest): Promise<DecideChoiceResult> {
    if (this.settings.role === "embedding") {
      throw new ConnectionMiss("noconnect", `connection ${this.connectionId} is configured for embeddings only`);
    }
    const questions = decideChoiceQuestion(req);
    const out = await this.decide({
      model: req.model,
      state: req.state,
      images: req.images,
      questions,
      signal: req.signal,
    });
    return extractDecideChoiceResult(out, req.criteria, req.model || this.settings.model);
  }

  async decideYesno(req: ConnectionDecideYesnoRequest): Promise<DecideYesnoResult> {
    if (this.settings.role === "embedding") {
      throw new ConnectionMiss("noconnect", `connection ${this.connectionId} is configured for embeddings only`);
    }
    const questions = decideYesnoQuestion(req);
    const out = await this.decide({
      model: req.model,
      state: req.state,
      images: req.images,
      questions,
      signal: req.signal,
    });
    return extractDecideYesnoResult(out, req.model || this.settings.model);
  }
}

const auxiliaryApiConfigSchema = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().min(1),
  model: z.string().default(""),
  models: z.array(z.string()).default([]),
});

type AuxiliaryApiConfig = z.output<typeof auxiliaryApiConfigSchema>;

const auxiliaryApiSecretsSchema = z.object({
  apiKey: z.string().optional(),
});

export class AuxiliaryApiDriverConnection extends ExpectationDriver<never, AuxiliaryApiConfig> {
  static override configurationSchema = auxiliaryApiConfigSchema;
  static override secretsSchema = auxiliaryApiSecretsSchema;
  static override configurationLabel = AUXILIARY_API_DRIVER_NAME;
  static readonly allowLocalDiscovery: boolean = true;
  static probeFetch: typeof fetch = fetch;
  @observable.shallow override accessor state: {
    models: string[];
    decisionModels: string[];
    modelNames: Record<string, string>;
    capabilities: CapabilityKind[];
    decision: DecisionCapabilities | undefined;
  } = { models: [], decisionModels: [], modelNames: {}, capabilities: ["embedding"], decision: undefined };

  static async adopt(args: DriverAdoptArgs, callback: AdoptCallback): Promise<DriverAdoptBags> {
    const settings: Record<string, unknown> = { ...(args.settings ?? {}) };
    let baseUrl = asAdoptString(settings.baseUrl);
    if (baseUrl === "") {
      const ans = await callback({
        kind: "input",
        title: "Endpoint URL",
        description: "OpenAI-compatible or vLLM /v1 endpoint URL",
      });
      baseUrl = ans.kind === "text" ? ans.input.trim() : "";
    }
    if (baseUrl === "") throw new Error("Endpoint URL is required");

    const egress = currentEgressPolicy();
    if (!this.allowLocalDiscovery || egress?.blockPrivateNetwork === true) {
      publicHttpUrl(baseUrl, { allowlist: egress?.allowlist });
    }
    settings.baseUrl = baseUrl;

    const secrets: Record<string, string> = {};
    let apiKey = asAdoptString(args.secrets?.apiKey);
    if (apiKey === "" && args.secrets === undefined) {
      const keyAns = await callback({
        kind: "input",
        title: "API token",
        description: "Optional. Leave empty if endpoint requires no authentication.",
        secret: true,
      });
      apiKey = keyAns.kind === "text" ? keyAns.input.trim() : "";
    }
    if (apiKey !== "") secrets.apiKey = apiKey;

    let selectedModel = asAdoptString(settings.model);
    let discoveredModels: readonly string[] = [];
    try {
      const probe = await probeEndpointModels({
        baseUrl,
        apiKey: secrets.apiKey,
        fetchImpl: this.probeFetch,
        signal: args.signal,
      });
      discoveredModels = probe.models;
      if (selectedModel === "" && probe.autoSelectedModel !== null) {
        // Single model returned by endpoint -> auto-populate immediately with zero extra prompt!
        selectedModel = probe.autoSelectedModel;
      }
    } catch {
      discoveredModels = [];
    }

    if (selectedModel === "") {
      if (discoveredModels.length > 1) {
        const numbered = discoveredModels.map((id, idx) => `${idx + 1}) ${id}`).join(", ");
        const pick = await callback({
          kind: "input",
          title: "Select model",
          description: `Available models: ${numbered} — enter model ID or number`,
        });
        const raw = pick.kind === "text" ? pick.input.trim() : "";
        const asIndex = Number.parseInt(raw, 10);
        if (
          Number.isInteger(asIndex) &&
          asIndex >= 1 &&
          asIndex <= discoveredModels.length &&
          String(asIndex) === raw
        ) {
          selectedModel = discoveredModels[asIndex - 1]!;
        } else {
          selectedModel = raw;
        }
      } else {
        const manual = await callback({
          kind: "input",
          title: "Model ID",
          description: "Enter the model identifier served by this endpoint",
        });
        selectedModel = manual.kind === "text" ? manual.input.trim() : "";
      }
    }
    if (selectedModel === "") throw new Error("Model selection is required");

    settings.model = selectedModel;
    settings.models = [...discoveredModels];

    const rawName = (args.name ?? "").trim();
    const resolvedName =
      rawName === "" || rawName === "Auxiliary API" || rawName === AUXILIARY_API_DRIVER_NAME
        ? (nameFromBaseUrl(baseUrl) ?? (selectedModel || rawName || AUXILIARY_API_DRIVER_NAME))
        : rawName;

    return {
      name: resolvedName,
      settings,
      secrets,
    };
  }

  override async bootstrap(): Promise<void> {
    const cls = this.constructor as typeof AuxiliaryApiDriverConnection;
    let models: string[] = [...this.settings.models];
    try {
      const probe = await probeEndpointModels({
        baseUrl: this.settings.baseUrl,
        apiKey: this.#apiKey(),
        fetchImpl: cls.probeFetch,
      });
      if (probe.models.length > 0) {
        models = [...probe.models];
      }
    } catch {
      /* keep configured models fallback */
    }
    const primary = this.settings.model.trim();
    if (primary !== "" && !models.includes(primary)) {
      models.unshift(primary);
    }
    const modelNames: Record<string, string> = {};
    for (const id of models) modelNames[id] = id;
    let decision: DecisionCapabilities | undefined;
    try {
      decision = await probeDecisionCapabilities({
        baseUrl: this.settings.baseUrl,
        apiKey: this.#apiKey(),
        fetchImpl: cls.probeFetch,
      });
    } catch {
      decision = undefined;
    }
    const capabilities: CapabilityKind[] =
      decision?.native === true ? ["embedding", "decision"] : ["embedding"];
    const decisionModels = decision?.native === true ? [...models] : [];
    runInAction(() => {
      this.state = { models, decisionModels, modelNames, capabilities, decision };
    });
  }

  protected override resolve(): ExpectationActor<never> {
    throw new Error("auxiliary-api executes via embed() / decide()");
  }

  #apiKey(): string | undefined {
    const raw = this.secrets.get("apiKey");
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
  }

  async embed(req: ConnectionEmbedRequest): Promise<EmbedResult> {
    return callEmbeddingsEndpoint({
      baseUrl: this.settings.baseUrl,
      apiKey: this.#apiKey(),
      model: req.model || this.settings.model,
      inputs: req.inputs,
      purpose: req.purpose,
      dimensions: req.dimensions,
      signal: req.signal,
    });
  }

  async decide(req: ConnectionDecisionRequest): Promise<DecisionResult> {
    if (
      this.bootstrapDone &&
      !this.state.capabilities.includes("decision") &&
      resolveKnownDecisionCapabilities(this.settings.baseUrl)?.native !== true
    ) {
      throw new ConnectionMiss("noconnect", `connection ${this.connectionId} does not support decision`);
    }
    const cls = this.constructor as typeof AuxiliaryApiDriverConnection;
    return callDecisionsEndpoint({
      baseUrl: this.settings.baseUrl,
      apiKey: this.#apiKey(),
      model: req.model || this.settings.model,
      state: req.state,
      images: req.images,
      questions: req.questions,
      capabilities: this.state.decision,
      fetchImpl: cls.probeFetch,
      signal: req.signal,
    });
  }

  async decideChoice(req: ConnectionDecideChoiceRequest): Promise<DecideChoiceResult> {
    const questions = decideChoiceQuestion(req);
    const out = await this.decide({
      model: req.model,
      state: req.state,
      images: req.images,
      questions,
      signal: req.signal,
    });
    return extractDecideChoiceResult(out, req.criteria, req.model || this.settings.model);
  }

  async decideYesno(req: ConnectionDecideYesnoRequest): Promise<DecideYesnoResult> {
    const questions = decideYesnoQuestion(req);
    const out = await this.decide({
      model: req.model,
      state: req.state,
      images: req.images,
      questions,
      signal: req.signal,
    });
    return extractDecideYesnoResult(out, req.model || this.settings.model);
  }
}

export class ServerAuxiliaryApiDriverConnection extends AuxiliaryApiDriverConnection {
  static override readonly allowLocalDiscovery = false;
}

export const localMlProvider = parseProviderRegistration({
  id: LOCAL_ML_DRIVER_NAME,
  name: "Local HuggingFace Models (Metal / CUDA)",
  description: "Native safetensors execution for calibrated FRIDA-Decisions and MTEB embeddings",
  contract: PROVIDER_SDK_CONTRACT,
  drivers: [
    {
      name: LOCAL_ML_DRIVER_NAME,
      description: "Local HuggingFace safetensors embeddings and calibrated decisions",
      abilityClaim: ["embedding", "decision"],
      multiplicity: "add-as-secondary",
      connection: LocalMlDriverConnection,
    },
  ],
});

export const auxiliaryApiProvider = parseProviderRegistration({
  id: AUXILIARY_API_DRIVER_NAME,
  name: "Auxiliary Inference API",
  description: "Remote OpenAI-compatible / vLLM embeddings and calibrated decision endpoint",
  contract: PROVIDER_SDK_CONTRACT,
  drivers: [
    {
      name: AUXILIARY_API_DRIVER_NAME,
      description: "Remote embeddings and calibrated decisions endpoint",
      abilityClaim: ["embedding", "decision"],
      multiplicity: "add-as-secondary",
      connection: AuxiliaryApiDriverConnection,
    },
  ],
});

export const auxiliaryApiServerProvider = parseProviderRegistration({
  id: AUXILIARY_API_DRIVER_NAME,
  name: "Auxiliary Inference API",
  description: "Remote OpenAI-compatible / vLLM embeddings and calibrated decision endpoint",
  contract: PROVIDER_SDK_CONTRACT,
  drivers: [
    {
      name: AUXILIARY_API_SERVER_DRIVER_NAME,
      description: "Remote embeddings and calibrated decisions endpoint",
      abilityClaim: ["embedding", "decision"],
      multiplicity: "add-as-secondary",
      connection: ServerAuxiliaryApiDriverConnection,
    },
  ],
});
