import { useEffect, useState } from "react";
import {
  AUX_MIN_FREE_DISK_GIB,
  recommendBrowserDecisionModel,
  recommendBrowserEmbeddingModels,
  Setting,
  SettingsGroup,
} from "@inhuman.tools/harness-ui";
import { Autocomplete, DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { ConnectStep, type ConnectInitialFlow } from "../connect-step.js";
import {
  asText,
  ConnectionRow,
  decisionModelsOf,
  formatDecisionProtocolLabel,
  isAuxiliaryOnly,
  isMcp,
  isWebOnly,
  listedConnections,
  Notice,
  parseDecisionLive,
  report,
  runControl,
  shownName,
  Success,
  useConnectionRun,
  type Conn,
} from "./shared.js";

type AuxiliaryDraft = {
  decisionConnectionId: string;
  decisionModel: string;
  embeddingMode: "off" | "local" | "api";
  embeddingConnectionId: string;
  embeddingModel: string;
  summaryConnectionId: string;
  summaryModel: string;
};

function readAuxiliaryDraft(kvs: Record<string, string | undefined> | undefined): AuxiliaryDraft {
  const rawMode = asText(kvs?.embeddingMode);
  return {
    decisionConnectionId: asText(kvs?.decisionConnection ?? kvs?.judgeConnection),
    decisionModel: asText(kvs?.decisionModel ?? kvs?.judgeModel),
    embeddingMode: rawMode === "local" || rawMode === "api" ? rawMode : "off",
    embeddingConnectionId: asText(kvs?.embeddingConnection),
    embeddingModel: asText(kvs?.embeddingModel),
    summaryConnectionId: asText(kvs?.summaryConnection),
    summaryModel: asText(kvs?.summaryModel),
  };
}

function connectionModels(spec: Conn | undefined): string[] {
  const raw = spec?.live?.models;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

function connectionDecisionModels(spec: Conn | undefined): string[] {
  const dedicated = decisionModelsOf(spec);
  const chat = connectionModels(spec);
  if (dedicated.length === 0) return chat;
  const seen = new Set(dedicated);
  return [...dedicated, ...chat.filter((id) => !seen.has(id))];
}

function ModelSlotField({
  label,
  hint,
  value,
  models,
  disabled,
  placeholder,
  onChange,
  onCommit,
}: {
  readonly label: string;
  readonly hint: string;
  readonly value: string;
  readonly models: readonly string[];
  readonly disabled: boolean;
  readonly placeholder: string;
  readonly onChange: (next: string) => void;
  readonly onCommit: (next: string) => void;
}) {
  if (models.length > 0 && !disabled) {
    const options = models.map((id) => ({ id, label: id }));
    return (
      <Setting label={label} hint={hint}>
        <Autocomplete
          label={label}
          allowsCustomValue
          options={options}
          inputValue={value}
          placeholder={placeholder}
          inputClassName="mono"
          spellCheck={false}
          onInputChange={onChange}
          onSelectionChange={(key) => {
            if (key == null) return;
            const picked = String(key);
            onChange(picked);
            onCommit(picked);
          }}
          onBlur={() => onCommit(value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onCommit(value);
          }}
        />
      </Setting>
    );
  }
  return (
    <Setting label={label} hint={hint}>
      <TextField
        label={label}
        value={value}
        inputClassName="mono"
        isDisabled={disabled}
        placeholder={placeholder}
        spellCheck={false}
        onChange={onChange}
        onBlur={() => onCommit(value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onCommit(value);
          }
        }}
      />
    </Setting>
  );
}

/** Live-apply settings panel for Decision model, Memory embeddings, Summary model, and local/auxiliary weights. */
export const MemorySettings = observer(function MemorySettingsView() {
  const { dial, ready, flowPort, notice, setNotice, success, run, reconnect, flow } = useConnectionRun();
  const kvs = dial.kernel?.root.kvs as Record<string, string | undefined> | undefined;
  const drivers = dial.kernel?.root.drivers as Record<string, unknown> | undefined;
  const supportsLocalMl = Boolean(drivers && "local-ml" in drivers);

  const [draft, setDraft] = useState<AuxiliaryDraft>(() => readAuxiliaryDraft(kvs));
  const [quickRole, setQuickRole] = useState<"" | "decision-local" | "embedding-local" | "api">("");
  const [quickRepo, setQuickRepo] = useState("");
  const [quickUrl, setQuickUrl] = useState("");
  const [quickModel, setQuickModel] = useState("");
  const [quickToken, setQuickToken] = useState("");
  const [quickSuccess, setQuickSuccess] = useState("");
  const [pendingQuickFlow, setPendingQuickFlow] = useState<{
    readonly role: "decision-local" | "embedding-local" | "api";
    readonly driver: "local-ml" | "auxiliary-api";
    readonly name: string;
    readonly settings: Record<string, unknown>;
    readonly fallbackModel: string;
    readonly flow: ConnectInitialFlow;
  } | null>(null);
  const [installing, setInstalling] = useState(false);

  const decisionConnKv = asText(kvs?.decisionConnection ?? kvs?.judgeConnection);
  const decisionModelKv = asText(kvs?.decisionModel ?? kvs?.judgeModel);
  const embeddingModeKv = asText(kvs?.embeddingMode);
  const embeddingConnKv = asText(kvs?.embeddingConnection);
  const embeddingModelKv = asText(kvs?.embeddingModel);
  const summaryConnKv = asText(kvs?.summaryConnection);
  const summaryModelKv = asText(kvs?.summaryModel);

  useEffect(() => {
    setDraft(readAuxiliaryDraft(kvs));
  }, [
    kvs,
    decisionConnKv,
    decisionModelKv,
    embeddingModeKv,
    embeddingConnKv,
    embeddingModelKv,
    summaryConnKv,
    summaryModelKv,
  ]);

  if (flow != null) return flow;

  const allConnections = listedConnections(dial);
  const eligibleConnections = allConnections.filter(([, spec]) => !isMcp(spec) && !isWebOnly(spec));
  const auxiliaryConnections = allConnections.filter(([, spec]) => isAuxiliaryOnly(spec));
  const connById = new Map(allConnections);

  const decisionRec = recommendBrowserDecisionModel();
  const embeddingRec = recommendBrowserEmbeddingModels();

  const patchKernel = (patch: Parameters<typeof dial.control.kernel.patchConfig>[0]) => {
    setNotice("");
    void runControl(ready, () => dial.control.kernel.patchConfig({ ...patch, auxiliaryOnboardingDone: true })).then(
      (err) => {
        if (err !== "") setNotice(err);
        return undefined;
      },
    );
  };

  const buildConnectionOptions = (emptyLabel: string, currentId: string) => {
    const options = [
      { id: "", label: emptyLabel },
      ...eligibleConnections.map(([id, spec]) => ({
        id,
        label: shownName(spec.name, id),
      })),
    ];
    if (currentId !== "" && !options.some((opt) => opt.id === currentId)) {
      options.push({ id: currentId, label: `${currentId} (disconnected)` });
    }
    return options;
  };

  const commitDecision = (nextConnId: string, nextModel: string) => {
    const conn = nextConnId.trim();
    const model = nextModel.trim();
    patchKernel({
      decisionConnectionId: conn === "" ? null : conn,
      decisionModel: conn === "" || model === "" ? null : model,
      judgeConnectionId: conn === "" ? null : conn,
      judgeModel: conn === "" || model === "" ? null : model,
    });
  };

  const commitEmbedding = (mode: AuxiliaryDraft["embeddingMode"], nextConnId: string, nextModel: string) => {
    const conn = nextConnId.trim();
    const model = nextModel.trim();
    patchKernel({
      embeddingMode: mode,
      embeddingConnectionId: mode === "off" || conn === "" ? null : conn,
      embeddingModel: mode === "off" || model === "" ? null : model,
    });
  };

  const commitSummary = (nextConnId: string, nextModel: string) => {
    const conn = nextConnId.trim();
    const model = nextModel.trim();
    patchKernel({
      summaryConnectionId: conn === "" ? null : conn,
      summaryModel: conn === "" || model === "" ? null : model,
    });
  };

  const resolveCreatedModel = (connectionId: string, fallbackModel: string): string => {
    const trimmed = fallbackModel.trim();
    if (trimmed !== "") return trimmed;
    const spec = dial.kernel?.root.connections?.[connectionId] as
      | { configuration?: { model?: unknown }; live?: { decisionModels?: unknown; models?: unknown } }
      | undefined;
    if (typeof spec?.configuration?.model === "string" && spec.configuration.model.trim() !== "") {
      return spec.configuration.model.trim();
    }
    const decisionModels = Array.isArray(spec?.live?.decisionModels) ? spec.live.decisionModels : [];
    const firstDecision = decisionModels.find((m): m is string => typeof m === "string" && m.trim() !== "");
    if (firstDecision !== undefined) return firstDecision.trim();
    const liveModels = Array.isArray(spec?.live?.models) ? spec.live.models : [];
    const firstLive = liveModels.find((m): m is string => typeof m === "string" && m.trim() !== "");
    return firstLive !== undefined ? firstLive.trim() : "";
  };

  const applyQuickConnection = (
    role: "decision-local" | "embedding-local" | "api",
    connectionId: string,
    fallbackModel: string,
  ) => {
    const resolvedModel = resolveCreatedModel(connectionId, fallbackModel);
    if (role === "decision-local") {
      setDraft((prev) => ({ ...prev, decisionConnectionId: connectionId, decisionModel: resolvedModel }));
      commitDecision(connectionId, resolvedModel);
      setQuickSuccess(`Connected local decision model (${connectionId}).`);
    } else if (role === "embedding-local") {
      setDraft((prev) => ({
        ...prev,
        embeddingMode: "local",
        embeddingConnectionId: connectionId,
        embeddingModel: resolvedModel,
      }));
      commitEmbedding("local", connectionId, resolvedModel);
      setQuickSuccess(`Connected local embedding model (${connectionId}).`);
    } else {
      const currentMissing = draft.decisionConnectionId === "" || !connById.has(draft.decisionConnectionId);
      if (currentMissing) {
        const nextModel = resolvedModel !== "" ? resolvedModel : draft.decisionModel;
        setDraft((prev) => ({ ...prev, decisionConnectionId: connectionId, decisionModel: nextModel }));
        commitDecision(connectionId, nextModel);
        setQuickSuccess(`Connected ${connectionId} and set it as the decision provider.`);
      } else {
        setQuickSuccess(`Connected ${connectionId}.`);
      }
    }
    setPendingQuickFlow(null);
    setQuickRole("");
    setQuickRepo("");
    setQuickUrl("");
    setQuickModel("");
    setQuickToken("");
  };

  const handleQuickCreate = async () => {
    if (!ready || installing) return;
    setNotice("");
    setQuickSuccess("");
    setInstalling(true);
    try {
      if (quickRole === "decision-local" || quickRole === "embedding-local") {
        const defaultRepo = quickRole === "decision-local" ? decisionRec.selected.id : embeddingRec.selected.id;
        const repo = quickRepo.trim() || defaultRepo;
        const name = repo.split("/").pop() ?? "local-ml";
        const settings: Record<string, unknown> = {
          source: "hf",
          role: quickRole === "decision-local" ? "decision" : "embedding",
          model: repo,
        };
        const res = await dial.control.connections.create({
          source: { kind: "driver", driver: "local-ml" },
          name,
          settings,
          ...(quickToken.trim() === "" ? {} : { secrets: { hfToken: quickToken.trim() } }),
        });
        if (res.status === "needs_input") {
          setPendingQuickFlow({
            role: quickRole,
            driver: "local-ml",
            name,
            settings,
            fallbackModel: repo,
            flow: {
              flowId: res.flowId,
              step: res.step,
              ...(res.expiresAtMs === undefined ? {} : { expiresAtMs: res.expiresAtMs }),
            },
          });
          return;
        }
        if (res.status === "cancelled") {
          setNotice("Connection cancelled.");
          return;
        }
        applyQuickConnection(quickRole, res.result.connectionId, repo);
      } else if (quickRole === "api") {
        if (quickUrl.trim() === "") {
          setNotice("Enter an OpenAI-compatible API endpoint URL.");
          return;
        }
        const model = quickModel.trim();
        const settings: Record<string, unknown> = {
          baseUrl: quickUrl.trim(),
          ...(model === "" ? {} : { model }),
        };
        const res = await dial.control.connections.create({
          source: { kind: "driver", driver: "auxiliary-api" },
          settings,
          secrets: quickToken.trim() === "" ? {} : { apiKey: quickToken.trim() },
        });
        if (res.status === "needs_input") {
          setPendingQuickFlow({
            role: "api",
            driver: "auxiliary-api",
            name: "",
            settings,
            fallbackModel: model,
            flow: {
              flowId: res.flowId,
              step: res.step,
              ...(res.expiresAtMs === undefined ? {} : { expiresAtMs: res.expiresAtMs }),
            },
          });
          return;
        }
        if (res.status === "cancelled") {
          setNotice("Connection cancelled.");
          return;
        }
        applyQuickConnection("api", res.result.connectionId, model);
      }
    } catch (error) {
      report(setNotice, error);
    } finally {
      setInstalling(false);
    }
  };

  const selectedDecisionConn = connById.get(draft.decisionConnectionId);
  const decisionModels = connectionDecisionModels(selectedDecisionConn);
  const selectedDecisionLive = parseDecisionLive(selectedDecisionConn?.live?.decision);
  const dedicatedDecisionCount = decisionModelsOf(selectedDecisionConn).length;
  const embeddingModels = connectionModels(connById.get(draft.embeddingConnectionId));
  const summaryModels = connectionModels(connById.get(draft.summaryConnectionId));

  const embeddingModeOptions = [
    { id: "off", label: "Off — exact keywords and identifiers only" },
    ...(supportsLocalMl ? [{ id: "local", label: "Local weights (Metal / CUDA)" }] : []),
    { id: "api", label: "Remote API (OpenAI-compatible /v1/embeddings)" },
  ];

  return (
    <>
      <Notice message={notice} />
      <Success message={quickSuccess || success} />
      <div className="flex flex-col gap-5">
        <SettingsGroup
          title="Decision model"
          intro="Fast structured model used for probability scoring, reranking, scripts, and the Auto mode judge."
        >
          <div className="settings-pair">
            <Setting
              label="Decision provider"
              hint={`Recommended local weights: ${decisionRec.selected.id} (needs ${AUX_MIN_FREE_DISK_GIB} GB free disk space).`}
            >
              <DropdownSelect
                label="Decision provider"
                value={draft.decisionConnectionId}
                isDisabled={!ready}
                options={buildConnectionOptions("Not configured", draft.decisionConnectionId)}
                onChange={(value) => {
                  const nextConn = value == null ? "" : String(value);
                  const candidateModels = connectionDecisionModels(connById.get(nextConn));
                  const nextModel =
                    nextConn === ""
                      ? ""
                      : draft.decisionModel !== ""
                        ? draft.decisionModel
                        : (candidateModels[0] ?? "");
                  setDraft({ ...draft, decisionConnectionId: nextConn, decisionModel: nextModel });
                  commitDecision(nextConn, nextModel);
                }}
              />
            </Setting>
            <ModelSlotField
              label="Decision model"
              hint="Pick a discovered model or enter a custom model ID."
              value={draft.decisionModel}
              models={decisionModels}
              disabled={!ready || draft.decisionConnectionId === ""}
              placeholder={
                draft.decisionConnectionId === ""
                  ? "Select a provider first"
                  : (decisionModels[0] ?? decisionRec.selected.id)
              }
              onChange={(decisionModel) => setDraft({ ...draft, decisionModel })}
              onCommit={(decisionModel) => commitDecision(draft.decisionConnectionId, decisionModel)}
            />
          </div>
          {selectedDecisionLive !== undefined ? (
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted" data-testid="decision-protocol-status">
              <span className="model-badge">
                {selectedDecisionLive.native
                  ? `Native ${formatDecisionProtocolLabel(selectedDecisionLive.protocol)}`
                  : "Simulated (chat/completions)"}
              </span>
              {selectedDecisionLive.features.length > 0 ? (
                <span>Features: {selectedDecisionLive.features.join(", ")}</span>
              ) : null}
              {dedicatedDecisionCount > 0 ? (
                <span>
                  · {dedicatedDecisionCount} decision {dedicatedDecisionCount === 1 ? "model" : "models"}
                </span>
              ) : null}
            </div>
          ) : null}
        </SettingsGroup>

        <SettingsGroup
          title="Memory embeddings"
          intro="Finds project memory notes by meaning in addition to exact keywords and code identifiers."
        >
          <Setting label="Embedding mode" hint={embeddingRec.caption}>
            <DropdownSelect
              label="Embedding mode"
              value={draft.embeddingMode}
              isDisabled={!ready}
              options={embeddingModeOptions}
              onChange={(value) => {
                const nextMode: AuxiliaryDraft["embeddingMode"] = value === "local" || value === "api" ? value : "off";
                setDraft({ ...draft, embeddingMode: nextMode });
                commitEmbedding(nextMode, draft.embeddingConnectionId, draft.embeddingModel);
              }}
            />
          </Setting>

          {draft.embeddingMode !== "off" ? (
            <div className="settings-pair">
              <Setting label="Embedding provider" hint="Provider exposing /v1/embeddings or local embedding weights.">
                <DropdownSelect
                  label="Embedding provider"
                  value={draft.embeddingConnectionId}
                  isDisabled={!ready}
                  options={buildConnectionOptions("Select provider…", draft.embeddingConnectionId)}
                  onChange={(value) => {
                    const nextConn = value == null ? "" : String(value);
                    const candidateModels = connectionModels(connById.get(nextConn));
                    const nextModel = draft.embeddingModel !== "" ? draft.embeddingModel : (candidateModels[0] ?? "");
                    setDraft({ ...draft, embeddingConnectionId: nextConn, embeddingModel: nextModel });
                    commitEmbedding(draft.embeddingMode, nextConn, nextModel);
                  }}
                />
              </Setting>
              <ModelSlotField
                label="Embedding model"
                hint="Pick a model or enter the exact embedding model identifier."
                value={draft.embeddingModel}
                models={embeddingModels}
                disabled={!ready || draft.embeddingConnectionId === ""}
                placeholder={
                  draft.embeddingConnectionId === ""
                    ? "Select a provider first"
                    : (embeddingModels[0] ?? embeddingRec.selected.id)
                }
                onChange={(embeddingModel) => setDraft({ ...draft, embeddingModel })}
                onCommit={(embeddingModel) =>
                  commitEmbedding(draft.embeddingMode, draft.embeddingConnectionId, embeddingModel)
                }
              />
            </div>
          ) : null}
        </SettingsGroup>

        <SettingsGroup
          title="Summary model"
          intro="Optional compact model for conversation compaction and note summaries. Inherits the active session model by default."
        >
          <div className="settings-pair">
            <Setting label="Summary provider" hint="Leave on Inherit to use the conversation's own model.">
              <DropdownSelect
                label="Summary provider"
                value={draft.summaryConnectionId}
                isDisabled={!ready}
                options={buildConnectionOptions("Inherit session model", draft.summaryConnectionId)}
                onChange={(value) => {
                  const nextConn = value == null ? "" : String(value);
                  const candidateModels = connectionModels(connById.get(nextConn));
                  const nextModel =
                    nextConn === "" ? "" : draft.summaryModel !== "" ? draft.summaryModel : (candidateModels[0] ?? "");
                  setDraft({ ...draft, summaryConnectionId: nextConn, summaryModel: nextModel });
                  commitSummary(nextConn, nextModel);
                }}
              />
            </Setting>
            <ModelSlotField
              label="Summary model"
              hint="Pick a compact model or enter a custom model ID."
              value={draft.summaryModel}
              models={summaryModels}
              disabled={!ready || draft.summaryConnectionId === ""}
              placeholder={
                draft.summaryConnectionId === "" ? "Inherits session model" : (summaryModels[0] ?? "Model ID")
              }
              onChange={(summaryModel) => setDraft({ ...draft, summaryModel })}
              onCommit={(summaryModel) => commitSummary(draft.summaryConnectionId, summaryModel)}
            />
          </div>
        </SettingsGroup>

        <SettingsGroup
          title="Auxiliary runtimes & local weights"
          intro="Install local HuggingFace weights or connect a dedicated OpenAI-compatible inference server (vLLM, llama.cpp, Ollama)."
        >
          <div className="settings-actions">
            {supportsLocalMl ? (
              <>
                <Button variant="secondary" disabled={!ready} onClick={() => setQuickRole("decision-local")}>
                  Download local Decision model
                </Button>
                <Button variant="secondary" disabled={!ready} onClick={() => setQuickRole("embedding-local")}>
                  Download local Embedding model
                </Button>
              </>
            ) : null}
            <Button variant="secondary" disabled={!ready} onClick={() => setQuickRole("api")}>
              Connect Auxiliary API
            </Button>
          </div>

          {pendingQuickFlow !== null && flowPort !== null ? (
            <div className="settings-row">
              <ConnectStep
                key={pendingQuickFlow.flow.flowId}
                start={{
                  driver: pendingQuickFlow.driver,
                  name: pendingQuickFlow.name,
                  settings: pendingQuickFlow.settings,
                }}
                port={flowPort}
                initialFlow={pendingQuickFlow.flow}
                submitLabel="Continue"
                onDone={(connectionId) => {
                  applyQuickConnection(pendingQuickFlow.role, connectionId, pendingQuickFlow.fallbackModel);
                }}
                onCancel={() => {
                  setPendingQuickFlow(null);
                  setNotice("Connection cancelled.");
                }}
              />
            </div>
          ) : quickRole !== "" ? (
            <div className="settings-row">
              {quickRole === "api" ? (
                <>
                  <TextField
                    label="API endpoint URL"
                    value={quickUrl}
                    inputClassName="mono"
                    placeholder="https://api.levanto.ai/v1"
                    spellCheck={false}
                    onChange={setQuickUrl}
                  />
                  <TextField
                    label="Model ID (optional)"
                    value={quickModel}
                    inputClassName="mono"
                    placeholder="Auto-detected from /models if omitted"
                    spellCheck={false}
                    onChange={setQuickModel}
                  />
                </>
              ) : (
                <TextField
                  label="HuggingFace repository"
                  value={
                    quickRepo || (quickRole === "decision-local" ? decisionRec.selected.id : embeddingRec.selected.id)
                  }
                  inputClassName="mono"
                  spellCheck={false}
                  onChange={setQuickRepo}
                />
              )}
              <TextField
                label={quickRole === "api" ? "API key (optional)" : "HuggingFace token (optional)"}
                type="password"
                value={quickToken}
                spellCheck={false}
                onChange={setQuickToken}
              />
              <div className="settings-actions">
                <Button variant="default" disabled={installing} onClick={() => void handleQuickCreate()}>
                  {installing ? "Connecting…" : "Connect and apply"}
                </Button>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setQuickRole("");
                    setQuickModel("");
                    setPendingQuickFlow(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          ) : null}

          {auxiliaryConnections.length > 0 ? (
            <div className="settings-list">
              {auxiliaryConnections.map(([id, spec]) => (
                <ConnectionRow
                  key={id}
                  id={id}
                  spec={spec}
                  showFacts
                  disabled={!ready}
                  onPatchEnabled={(connectionId, enabled) =>
                    run(() => dial.control.connections.patch({ connectionId, enabled }))
                  }
                  onLogout={(connectionId) => run(() => dial.control.connections.logout({ connectionId }))}
                  onDelete={(connectionId) => run(() => dial.control.connections.delete({ connectionId }))}
                  onReconnect={reconnect}
                  onRefreshModels={(connectionId) =>
                    run(() => dial.control.connections.refreshModels({ connectionId }))
                  }
                />
              ))}
            </div>
          ) : null}
        </SettingsGroup>
      </div>
    </>
  );
});
