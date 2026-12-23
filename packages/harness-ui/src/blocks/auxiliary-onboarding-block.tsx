import { useState, type ReactNode } from "react";

import {
  AUX_MIN_FREE_DISK_GIB,
  recommendBrowserDecisionModel,
  recommendBrowserEmbeddingModels,
} from "./auxiliary-catalog.js";
import { ConnectStepBlock, type ConnectFlowPort, type ConnectInitialFlow } from "./connect-step-block.js";
import { Button } from "../primitives/button.js";
import { TextField } from "../primitives/text-field.js";

export interface ExistingProviderModelOption {
  readonly connectionId: string;
  readonly connectionName: string;
  readonly model: string;
}

export interface CreateAuxiliaryConnectionInput {
  readonly driver: "local-ml" | "auxiliary-api";
  readonly name: string;
  readonly settings: Record<string, unknown>;
  readonly secrets?: Record<string, string>;
}

export type CreateAuxiliaryConnectionResult =
  | { readonly status: "done"; readonly connectionId: string; readonly resolvedModel?: string }
  | { readonly status: "needs_input"; readonly flow: ConnectInitialFlow }
  | { readonly status: "cancelled" };

export interface AuxiliaryOnboardingBlockProps {
  readonly stage: "decision" | "embedding";
  readonly supportsLocalMl: boolean;
  readonly existingModels: readonly ExistingProviderModelOption[];
  readonly flowPort: ConnectFlowPort | null;
  readonly notice?: ReactNode;
  readonly locale?: string;
  readonly initialRamGb?: number;
  readonly onCreateConnection: (input: CreateAuxiliaryConnectionInput) => Promise<CreateAuxiliaryConnectionResult>;
  readonly onSaveDecision: (selection: { readonly connectionId: string; readonly model: string }) => Promise<void>;
  readonly onSaveEmbedding: (
    selection:
      | { readonly mode: "off" }
      | { readonly mode: "local" | "api"; readonly connectionId: string; readonly model: string },
  ) => Promise<void>;
}

const RAM_PRESETS: ReadonlyArray<{ readonly gb: number; readonly label: string }> = [
  { gb: 32, label: "< 48 GB RAM (<2B tier)" },
  { gb: 64, label: "48–127 GB RAM (<8B tier)" },
  { gb: 128, label: "128 GB+ RAM (<32B tier)" },
];

export function AuxiliaryOnboardingBlock({
  stage,
  supportsLocalMl,
  existingModels,
  flowPort,
  notice,
  locale,
  initialRamGb,
  onCreateConnection,
  onSaveDecision,
  onSaveEmbedding,
}: AuxiliaryOnboardingBlockProps) {
  const [ramGb, setRamGb] = useState<number>(() => initialRamGb ?? 32);
  const decisionRec = recommendBrowserDecisionModel(ramGb);
  const embeddingRec = recommendBrowserEmbeddingModels({ locale, ramGb });

  const defaultMode =
    stage === "decision"
      ? existingModels.length > 0
        ? "existing"
        : supportsLocalMl
          ? "local"
          : "api"
      : supportsLocalMl
        ? "local"
        : "off";

  const [mode, setMode] = useState<"existing" | "local" | "api" | "off">(defaultMode);
  const [localSource, setLocalSource] = useState<"hf" | "path">("hf");
  const [hfRepoOverride, setHfRepoOverride] = useState("");
  const [localPath, setLocalPath] = useState("");
  const [hfToken, setHfToken] = useState("");
  const [apiUrl, setApiUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [apiModel, setApiModel] = useState("");
  const [pickedExistingIdx, setPickedExistingIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingFlow, setPendingFlow] = useState<{
    readonly driver: "local-ml" | "auxiliary-api";
    readonly createdMode: "local" | "api";
    readonly name: string;
    readonly settings: Record<string, unknown>;
    readonly fallbackModel: string;
    readonly flow: ConnectInitialFlow;
  } | null>(null);

  const effectiveHfRepo =
    hfRepoOverride.trim() !== ""
      ? hfRepoOverride.trim()
      : stage === "decision"
        ? decisionRec.selected.id
        : embeddingRec.selected.id;

  const heading = stage === "decision" ? "Select a decision model" : "Configure memory vector search";
  const subtitle =
    stage === "decision"
      ? "Required for auto-policy approvals, reranking, and structured script decisions. Choose a local calibrated model, an API endpoint, or a cheap model from your connected provider."
      : "Optional semantic embeddings for hybrid memory recall. Keep lexical FTS only, download an MTEB-recommended safetensors model, or connect via API.";

  const finishCreatedConnection = async (
    createdMode: "local" | "api",
    connectionId: string,
    fallbackModel: string,
  ): Promise<void> => {
    const model = fallbackModel.trim() || connectionId;
    if (stage === "decision") {
      await onSaveDecision({ connectionId, model });
    } else {
      await onSaveEmbedding({ mode: createdMode, connectionId, model });
    }
  };

  const handleSubmit = async (): Promise<void> => {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      if (stage === "embedding" && mode === "off") {
        await onSaveEmbedding({ mode: "off" });
        return;
      }

      if (stage === "decision" && mode === "existing") {
        const chosen = existingModels[pickedExistingIdx] ?? existingModels[0];
        if (chosen === undefined) {
          setError("No model available on connected providers. Connect via API or download a local model.");
          return;
        }
        await onSaveDecision({ connectionId: chosen.connectionId, model: chosen.model });
        return;
      }

      if (mode === "local") {
        const settings: Record<string, unknown> =
          localSource === "path"
            ? { source: "path", role: stage, localPath: localPath.trim(), model: localPath.trim() }
            : { source: "hf", role: stage, model: effectiveHfRepo };
        const secrets = hfToken.trim() === "" ? undefined : { hfToken: hfToken.trim() };
        const name =
          localSource === "path"
            ? `local-${stage}`
            : (effectiveHfRepo.split("/").pop() ?? `local-${stage}`);
        const res = await onCreateConnection({ driver: "local-ml", name, settings, secrets });
        if (res.status === "needs_input") {
          setPendingFlow({
            driver: "local-ml",
            createdMode: "local",
            name,
            settings,
            fallbackModel: localSource === "path" ? localPath.trim() : effectiveHfRepo,
            flow: res.flow,
          });
          return;
        }
        if (res.status === "cancelled") {
          setError("Cancelled.");
          return;
        }
        const modelId = res.resolvedModel ?? (localSource === "path" ? localPath.trim() : effectiveHfRepo);
        await finishCreatedConnection("local", res.connectionId, modelId);
        return;
      }

      if (mode === "api") {
        if (apiUrl.trim() === "") {
          setError("Endpoint URL is required.");
          return;
        }
        const settings: Record<string, unknown> = {
          baseUrl: apiUrl.trim(),
          ...(apiModel.trim() === "" ? {} : { model: apiModel.trim() }),
        };
        const secrets: Record<string, string> = apiKey.trim() === "" ? {} : { apiKey: apiKey.trim() };
        const name = `${stage}-api`;
        const res = await onCreateConnection({ driver: "auxiliary-api", name, settings, secrets });
        if (res.status === "needs_input") {
          setPendingFlow({
            driver: "auxiliary-api",
            createdMode: "api",
            name,
            settings,
            fallbackModel: apiModel.trim(),
            flow: res.flow,
          });
          return;
        }
        if (res.status === "cancelled") {
          setError("Cancelled.");
          return;
        }
        await finishCreatedConnection("api", res.connectionId, res.resolvedModel ?? apiModel.trim());
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="splash" aria-label={heading} data-onboarding-stage={stage}>
      <div className="splash-column">
        <header className="splash-head">
          <p className="aux-onboarding-caption">{stage === "decision" ? "Step 2 of 3 · Required" : "Step 3 of 3 · Optional"}</p>
          <h1>{heading}</h1>
          <p>{subtitle}</p>
        </header>
        {notice}
        {error !== "" ? (
          <p className="aux-onboarding-error" role="alert">
            {error}
          </p>
        ) : null}

        {pendingFlow !== null && flowPort !== null ? (
          <section className="splash-panel" aria-label="Configure model endpoint">
            <ConnectStepBlock
              key={pendingFlow.flow.flowId}
              start={{ driver: pendingFlow.driver, name: pendingFlow.name, settings: pendingFlow.settings }}
              port={flowPort}
              initialFlow={pendingFlow.flow}
              submitLabel="Continue"
              onDone={(connectionId) => {
                const pending = pendingFlow;
                setPendingFlow(null);
                setBusy(true);
                setError("");
                void finishCreatedConnection(pending.createdMode, connectionId, pending.fallbackModel)
                  .catch((err: unknown) => {
                    setError(err instanceof Error ? err.message : String(err));
                  })
                  .finally(() => {
                    setBusy(false);
                  });
              }}
              onCancel={() => setPendingFlow(null)}
            />
          </section>
        ) : (
          <section className="splash-panel aux-onboarding-panel" aria-label={heading}>
            <div className="aux-onboarding-tabs" role="tablist" aria-label="Setup method">
              {stage === "embedding" ? (
                <Button
                  variant={mode === "off" ? "default" : "secondary"}
                  type="button"
                  onClick={() => setMode("off")}
                >
                  Off (FTS lexical only)
                </Button>
              ) : null}
              {stage === "decision" && existingModels.length > 0 ? (
                <Button
                  variant={mode === "existing" ? "default" : "secondary"}
                  type="button"
                  onClick={() => setMode("existing")}
                >
                  Use connected provider
                </Button>
              ) : null}
              {supportsLocalMl ? (
                <Button
                  variant={mode === "local" ? "default" : "secondary"}
                  type="button"
                  onClick={() => setMode("local")}
                >
                  Download / run locally
                </Button>
              ) : null}
              <Button
                variant={mode === "api" ? "default" : "secondary"}
                type="button"
                onClick={() => setMode("api")}
              >
                Connect via API
              </Button>
            </div>

            {mode === "off" && stage === "embedding" ? (
              <p className="aux-onboarding-note">
                Canonical project memory will use dual exact-identifier + subword FTS search with zero extra disk or RAM usage. You can enable vector embeddings anytime in Settings.
              </p>
            ) : null}

            {mode === "existing" && stage === "decision" ? (
              <div className="aux-onboarding-field">
                <label className="aux-onboarding-label" htmlFor="decision-existing-select">
                  Cheap decision / policy model
                </label>
                <select
                  id="decision-existing-select"
                  aria-label="Cheap decision / policy model"
                  className="field-input"
                  value={String(pickedExistingIdx)}
                  onChange={(e) => setPickedExistingIdx(Number.parseInt(e.target.value, 10) || 0)}
                >
                  {existingModels.map((opt, idx) => (
                    <option key={`${opt.connectionId}:${opt.model}`} value={String(idx)}>
                      {opt.connectionName} — {opt.model}
                    </option>
                  ))}
                </select>
              </div>
            ) : null}

            {mode === "local" && supportsLocalMl ? (
              <div className="aux-onboarding-stack">
                <div className="aux-onboarding-tabs">
                  <Button
                    variant={localSource === "hf" ? "secondary" : "ghost"}
                    type="button"
                    onClick={() => setLocalSource("hf")}
                  >
                    Download from HuggingFace
                  </Button>
                  <Button
                    variant={localSource === "path" ? "secondary" : "ghost"}
                    type="button"
                    onClick={() => setLocalSource("path")}
                  >
                    Local directory path
                  </Button>
                </div>

                {localSource === "hf" ? (
                  <>
                    <div className="aux-onboarding-field">
                      <label className="aux-onboarding-label" htmlFor="aux-ram-tier">
                        Machine memory profile
                      </label>
                      <select
                        id="aux-ram-tier"
                        aria-label="Machine memory profile"
                        className="field-input"
                        value={String(ramGb)}
                        onChange={(e) => {
                          setRamGb(Number.parseInt(e.target.value, 10) || 32);
                          setHfRepoOverride("");
                        }}
                      >
                        {RAM_PRESETS.map((preset) => (
                          <option key={preset.gb} value={String(preset.gb)}>
                            {preset.label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <TextField
                      label="HuggingFace model repository"
                      value={effectiveHfRepo}
                      inputClassName="mono"
                      spellCheck={false}
                      onChange={setHfRepoOverride}
                    />
                    <p className="aux-onboarding-caption" data-testid="aux-recommendation-caption">
                      {stage === "decision"
                        ? `Recommended: ${decisionRec.selected.id} (~${decisionRec.selected.estimatedGb} GB safetensors) — ${decisionRec.selected.summary}`
                        : embeddingRec.caption}
                    </p>
                    <p className="aux-onboarding-caption">
                      Native safetensors on Metal / CUDA (no GGUF quantization loss). Installation requires at least {AUX_MIN_FREE_DISK_GIB} GB of free disk space remaining after download.
                    </p>
                    <p className="aux-onboarding-caption">
                      Weights download in the background after you continue — the app stays usable meanwhile (memory
                      search falls back to lexical FTS), and progress is shown in Settings → Connections.
                    </p>
                    <TextField
                      label="HuggingFace token (optional)"
                      type="password"
                      value={hfToken}
                      placeholder="hf_..."
                      spellCheck={false}
                      onChange={setHfToken}
                    />
                  </>
                ) : (
                  <TextField
                    label="Local checkpoint folder"
                    value={localPath}
                    inputClassName="mono"
                    placeholder="/path/to/model-folder (containing config.json + *.safetensors)"
                    spellCheck={false}
                    onChange={setLocalPath}
                  />
                )}
              </div>
            ) : null}

            {mode === "api" ? (
              <div className="aux-onboarding-stack">
                <TextField
                  label="Endpoint URL"
                  value={apiUrl}
                  inputClassName="mono"
                  placeholder="https://... or http://127.0.0.1:8000/v1"
                  spellCheck={false}
                  onChange={setApiUrl}
                />
                <TextField
                  label="API token (optional)"
                  type="password"
                  value={apiKey}
                  placeholder="Leave empty if unauthenticated"
                  spellCheck={false}
                  onChange={setApiKey}
                />
                <TextField
                  label="Model ID (optional — auto-selected if endpoint serves 1 model)"
                  value={apiModel}
                  inputClassName="mono"
                  placeholder="Auto-detected from GET /models"
                  spellCheck={false}
                  onChange={setApiModel}
                />
              </div>
            ) : null}

            <div>
              <Button variant="default" type="button" disabled={busy} onClick={() => void handleSubmit()}>
                {busy
                  ? "Configuring…"
                  : stage === "decision"
                    ? "Save decision model & continue"
                    : "Finish setup"}
              </Button>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
