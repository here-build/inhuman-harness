import { useEffect, useState } from "react";
import {
  AUX_MIN_FREE_DISK_GIB,
  recommendBrowserDecisionModel,
  recommendBrowserEmbeddingModels,
  Setting,
  SettingsGroup,
} from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { asText, isDaemonReady, listedConnections, Notice, report, runControl, Success } from "./shared.js";
import { useDial } from "../../client/context.js";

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

/** Settings panel for explicit Decision model, optional Memory Vector Embeddings, and reserved Summary model. */
export const MemorySettings = observer(function MemorySettingsView() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const kvs = dial.kernel?.root.kvs as Record<string, string | undefined> | undefined;
  const drivers = dial.kernel?.root.drivers as Record<string, unknown> | undefined;
  const supportsLocalMl = Boolean(drivers && "local-ml" in drivers);

  const [draft, setDraft] = useState<AuxiliaryDraft>(() => readAuxiliaryDraft(kvs));
  const [notice, setNotice] = useState("");
  const [success, setSuccess] = useState("");
  const [quickRole, setQuickRole] = useState<"" | "decision-local" | "embedding-local" | "api">("");
  const [quickRepo, setQuickRepo] = useState("");
  const [quickUrl, setQuickUrl] = useState("");
  const [quickToken, setQuickToken] = useState("");
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    setDraft(readAuxiliaryDraft(kvs));
  }, [kvs]);

  const connections = listedConnections(dial);
  const decisionRec = recommendBrowserDecisionModel();
  const embeddingRec = recommendBrowserEmbeddingModels();

  const saveDraft = () => {
    if (!ready) return;
    setNotice("");
    setSuccess("");
    if (draft.decisionConnectionId.trim() === "" || draft.decisionModel.trim() === "") {
      setNotice("Decision connection and model are required for auto-policy and scripts.");
      return;
    }
    void runControl(ready, async () => {
      await dial.control.kernel.patchConfig({
        decisionConnectionId: draft.decisionConnectionId.trim(),
        decisionModel: draft.decisionModel.trim(),
        judgeConnectionId: draft.decisionConnectionId.trim(),
        judgeModel: draft.decisionModel.trim(),
        embeddingMode: draft.embeddingMode,
        embeddingConnectionId: draft.embeddingMode === "off" ? null : draft.embeddingConnectionId.trim() || null,
        embeddingModel: draft.embeddingMode === "off" ? null : draft.embeddingModel.trim() || null,
        summaryConnectionId: draft.summaryConnectionId.trim() || null,
        summaryModel: draft.summaryModel.trim() || null,
        auxiliaryOnboardingDone: true,
      });
    }).then((err) => {
      if (err === "") setSuccess("Auxiliary model settings saved.");
      else setNotice(err);
      return undefined;
    });
  };

  const handleQuickCreate = async () => {
    if (!ready || installing) return;
    setNotice("");
    setSuccess("");
    setInstalling(true);
    try {
      if (quickRole === "decision-local" || quickRole === "embedding-local") {
        const defaultRepo = quickRole === "decision-local" ? decisionRec.selected.id : embeddingRec.selected.id;
        const repo = quickRepo.trim() || defaultRepo;
        const res = await dial.control.connections.create({
          source: { kind: "driver", driver: "local-ml" },
          name: repo.split("/").pop() ?? "local-ml",
          settings: {
            source: "hf",
            role: quickRole === "decision-local" ? "decision" : "embedding",
            model: repo,
          },
          ...(quickToken.trim() === "" ? {} : { secrets: { hfToken: quickToken.trim() } }),
        });
        if (res.status === "done") {
          if (quickRole === "decision-local") {
            setDraft((prev) => ({ ...prev, decisionConnectionId: res.result.connectionId, decisionModel: repo }));
          } else {
            setDraft((prev) => ({
              ...prev,
              embeddingMode: "local",
              embeddingConnectionId: res.result.connectionId,
              embeddingModel: repo,
            }));
          }
          setQuickRole("");
          setSuccess(`Installed local safetensors connection (${res.result.connectionId}). Click Save to apply.`);
        }
      } else if (quickRole === "api") {
        if (quickUrl.trim() === "") {
          setNotice("Endpoint URL is required.");
          return;
        }
        const res = await dial.control.connections.create({
          source: { kind: "driver", driver: "auxiliary-api" },
          name: "auxiliary-api",
          settings: { baseUrl: quickUrl.trim() },
          ...(quickToken.trim() === "" ? {} : { secrets: { apiKey: quickToken.trim() } }),
        });
        if (res.status === "done") {
          setQuickRole("");
          setSuccess(`Connected API (${res.result.connectionId}). Select it below and click Save.`);
        }
      }
    } catch (error) {
      report(setNotice, error);
    } finally {
      setInstalling(false);
    }
  };

  return (
    <>
      <Notice message={notice} />
      <Success message={success} />
      <div className="flex flex-col gap-4">
        <SettingsGroup
          title="Decision & Auto-Policy Model"
          intro="Calibrated probability scorer or cheap structured model used for auto-mode approvals, reranking, and scripts."
        >
          <Setting
            label="Decision connection"
            hint={`Local HF recommendation: ${decisionRec.selected.id} (requires ${AUX_MIN_FREE_DISK_GIB} GB free disk headroom).`}
          >
            <select
              aria-label="Decision connection"
              className="field-input"
              value={draft.decisionConnectionId}
              onChange={(e) => setDraft({ ...draft, decisionConnectionId: e.target.value })}
            >
              <option value="">Select connection…</option>
              {connections.map(([id, spec]) => (
                <option key={id} value={id}>
                  {spec.name ?? id} ({id})
                </option>
              ))}
            </select>
          </Setting>
          <Setting label="Decision model ID" hint="Exact model identifier on the chosen connection.">
            <TextField
              label="Decision model ID"
              value={draft.decisionModel}
              inputClassName="mono"
              placeholder={decisionRec.selected.id}
              spellCheck={false}
              onChange={(decisionModel) => setDraft({ ...draft, decisionModel })}
            />
          </Setting>
        </SettingsGroup>

        <SettingsGroup
          title="Memory Vector Embeddings"
          intro="Optional dense semantic retrieval fused via Reciprocal Rank Fusion with exact-identifier and subword FTS."
        >
          <Setting label="Embedding mode" hint={embeddingRec.caption}>
            <select
              aria-label="Embedding mode"
              className="field-input"
              value={draft.embeddingMode}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  embeddingMode: (e.target.value as AuxiliaryDraft["embeddingMode"]) || "off",
                })
              }
            >
              <option value="off">Off (lexical FTS only)</option>
              {supportsLocalMl ? <option value="local">Local safetensors (Metal / CUDA)</option> : null}
              <option value="api">Remote API (vLLM / OpenAI-compatible)</option>
            </select>
          </Setting>

          {draft.embeddingMode !== "off" ? (
            <>
              <Setting label="Embedding connection" hint="Connection providing /v1/embeddings or local-ml worker.">
                <select
                  aria-label="Embedding connection"
                  className="field-input"
                  value={draft.embeddingConnectionId}
                  onChange={(e) => setDraft({ ...draft, embeddingConnectionId: e.target.value })}
                >
                  <option value="">Select connection…</option>
                  {connections.map(([id, spec]) => (
                    <option key={id} value={id}>
                      {spec.name ?? id} ({id})
                    </option>
                  ))}
                </select>
              </Setting>
              <Setting label="Embedding model ID" hint="Model identifier used to index and query memory notes.">
                <TextField
                  label="Embedding model ID"
                  value={draft.embeddingModel}
                  inputClassName="mono"
                  placeholder={embeddingRec.selected.id}
                  spellCheck={false}
                  onChange={(embeddingModel) => setDraft({ ...draft, embeddingModel })}
                />
              </Setting>
            </>
          ) : null}
        </SettingsGroup>

        <SettingsGroup
          title="Summary Model (Reserved)"
          intro="Optional compact model slot reserved for background conversation compaction and note summarization."
        >
          <Setting label="Summary connection" hint="Leave empty to inherit the session model until configured.">
            <select
              aria-label="Summary connection"
              className="field-input"
              value={draft.summaryConnectionId}
              onChange={(e) => setDraft({ ...draft, summaryConnectionId: e.target.value })}
            >
              <option value="">Default (inherit)</option>
              {connections.map(([id, spec]) => (
                <option key={id} value={id}>
                  {spec.name ?? id} ({id})
                </option>
              ))}
            </select>
          </Setting>
          <Setting label="Summary model ID" hint="Optional model ID for future summarization tasks.">
            <TextField
              label="Summary model ID"
              value={draft.summaryModel}
              inputClassName="mono"
              placeholder="Optional"
              spellCheck={false}
              onChange={(summaryModel) => setDraft({ ...draft, summaryModel })}
            />
          </Setting>
        </SettingsGroup>

        <div className="flex flex-wrap gap-2">
          <Button variant="default" disabled={!ready} onClick={saveDraft}>
            Save auxiliary models
          </Button>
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

        {quickRole !== "" ? (
          <div className="flex flex-col gap-2 pt-2">
            {quickRole === "api" ? (
              <TextField
                label="API Endpoint URL"
                value={quickUrl}
                inputClassName="mono"
                placeholder="http://127.0.0.1:8000/v1"
                spellCheck={false}
                onChange={setQuickUrl}
              />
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
              label="Token (optional)"
              type="password"
              value={quickToken}
              spellCheck={false}
              onChange={setQuickToken}
            />
            <div className="flex gap-2">
              <Button variant="secondary" disabled={installing} onClick={() => void handleQuickCreate()}>
                {installing ? "Setting up…" : "Connect"}
              </Button>
              <Button variant="ghost" onClick={() => setQuickRole("")}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
});
