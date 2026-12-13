import { useEffect, useState } from "react";
import { REASONING_EFFORTS, formatReasoningEffortLabel, isReasoningEffort } from "@inhuman.tools/harness-model";
import {
  naturalName,
  providerRows,
  type ConnectFlowPort,
  type ConnectInitialFlow,
  type ConnectStepStart,
} from "@inhuman.tools/harness-ui";
import { DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { ToggleButton, ToggleButtonGroup } from "@inhuman.tools/harness-ui/primitives/form-controls";
import { observer } from "mobx-react-lite";

import { useDial } from "../../client/context.js";
import { ConnectStep, createConnectFlowPort } from "../connect-step.js";
import { completionWires, type ModelCatalogSource } from "../model-choice.js";
import { resolveProjectId } from "../project-skills.js";
import {
  ConnectionRow,
  Empty,
  Group,
  isDaemonReady,
  isModelProvider,
  listedConnections,
  Notice,
  openProject,
  report,
  runControl,
  shownName,
  Success,
  useConnectionRun,
} from "./shared.js";

type ParsedRemoteStatus = {
  readonly loggedIn?: boolean;
  readonly email?: string;
  readonly machineName?: string;
  readonly connected?: boolean;
  readonly lastError?: string;
};

/** Remote relay access panel rendered inside Runtime & Interface. */
export const RemoteAccess = observer(function RemoteAccessView() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const localPlane = dial.local;
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [loginFlow, setLoginFlow] = useState<ConnectInitialFlow | null>(null);
  if (localPlane == null) return null;

  let status: ParsedRemoteStatus = {};
  const raw = dial.kernelMeta?.list[0]?.remoteStatusJson;
  if (raw != null && raw !== "") {
    try {
      status = JSON.parse(raw) as ParsedRemoteStatus;
    } catch {
      status = {};
    }
  }

  const remotePort: ConnectFlowPort = {
    startCreate: async () => {
      const res = await localPlane.remote.startLogin({});
      if (res.status !== "done") return res;
      return { status: "done", result: { connectionId: res.result.machineId, authenticated: true } };
    },
    startAuth: async () => ({ status: "done", result: { authenticated: true } }),
    submitFlow: (flowId, answer) => dial.flow.submit({ flowId, answer }),
    cancelFlow: (flowId) => dial.flow.cancel({ flowId }),
  };

  if (loginFlow != null) {
    return (
      <Group
        title="Remote access"
        intro="Connect this local daemon to the remote relay so you can open and control your sessions from other devices."
      >
        <ConnectStep
          key={loginFlow.flowId}
          start={{ driver: "remote", name: "Remote access" }}
          port={remotePort}
          initialFlow={loginFlow}
          submitLabel="Continue"
          onDone={() => {
            setLoginFlow(null);
            setNotice("");
          }}
          onCancel={() => setLoginFlow(null)}
        />
      </Group>
    );
  }

  return (
    <Group
      title="Remote access"
      intro="Connect this local daemon to the remote relay so you can open and control your sessions from other devices."
    >
      <Notice message={notice} />
      <div className="settings-row">
        <div className="settings-row-main">
          <div className="settings-grow">
            <p className="text-sm font-strong">
              {status.loggedIn ? shownName(status.email ?? status.machineName, "Remote relay") : "Remote relay"}
            </p>
            <p className="text-sm text-muted">
              {status.loggedIn
                ? `${shownName(status.machineName, "Machine")} · ${status.connected ? "Connected" : "Disconnected"}`
                : "Not signed in"}
            </p>
            {status.lastError ? <p className="text-sm text-danger">{status.lastError}</p> : null}
          </div>
          {status.loggedIn ? (
            <Button
              variant="ghost"
              disabled={!ready || busy}
              onClick={() => {
                setBusy(true);
                setNotice("");
                void runControl(ready, () => localPlane.remote.logout({}))
                  .then(setNotice)
                  .finally(() => setBusy(false));
              }}
            >
              Sign out
            </Button>
          ) : (
            <Button
              variant="secondary"
              disabled={!ready || busy}
              onClick={() => {
                setBusy(true);
                setNotice("");
                void localPlane.remote
                  .startLogin({})
                  .then((res) => {
                    if (res.status === "needs_input") {
                      setLoginFlow({
                        flowId: res.flowId,
                        step: res.step,
                        ...(res.expiresAtMs === undefined ? {} : { expiresAtMs: res.expiresAtMs }),
                      });
                    } else if (res.status === "cancelled") {
                      setNotice("Remote sign-in was cancelled.");
                    }
                    return undefined;
                  })
                  .catch((error: unknown) => report(setNotice, error))
                  .finally(() => setBusy(false));
              }}
            >
              Sign in
            </Button>
          )}
        </div>
      </div>
    </Group>
  );
});

function encodeModelKey(connection: string, model: string): string {
  return model === "" ? "" : `${connection}\0${model}`;
}

function decodeModelKey(key: string): { readonly connection: string; readonly model: string } {
  if (key === "") return { connection: "", model: "" };
  const sep = key.indexOf("\0");
  if (sep === -1) return { connection: "", model: key };
  return { connection: key.slice(0, sep), model: key.slice(sep + 1) };
}

/** Completion model defaults and connected model providers management view. */
export const Connections = observer(function ConnectionsView() {
  const { dial, ready, notice, setNotice, success, run, reconnect, flow } = useConnectionRun();
  const [adding, setAdding] = useState(false);
  const projectPath = openProject(dial);
  const [defaultScope, setDefaultScope] = useState<"global" | "project">("global");
  useEffect(() => {
    if (projectPath == null && defaultScope === "project") setDefaultScope("global");
  }, [projectPath, defaultScope]);

  const models = listedConnections(dial).filter(([, spec]) => isModelProvider(spec));
  const catalogMap = (dial.kernel?.root.connections ?? {}) as Record<string, ModelCatalogSource | undefined>;
  const wires = completionWires(catalogMap);

  const kernelKvs = dial.kernel?.root.kvs ?? {};
  const heldProject =
    projectPath == null
      ? null
      : dial.project?.root.path === projectPath
        ? dial.project.root
        : (dial.projects.get(projectPath)?.root ?? null);
  const projectKvs = heldProject?.kvs ?? {};

  const activeScope = projectPath != null && defaultScope === "project" ? "project" : "global";
  const currentConnection = ((activeScope === "project" ? projectKvs.connection : kernelKvs.connection) ?? "").trim();
  const currentModel = ((activeScope === "project" ? projectKvs.model : kernelKvs.model) ?? "").trim();
  const currentModelKey = encodeModelKey(currentConnection, currentModel);
  const currentEffort = (
    (activeScope === "project" ? projectKvs.reasoningEffort : kernelKvs.reasoningEffort) ?? ""
  ).trim();

  const modelOptions: { id: string; label: string }[] = [
    {
      id: "",
      label: activeScope === "project" ? "Inherit global default" : "Auto (last used model)",
    },
  ];
  for (const wire of wires) {
    for (const choice of wire.choices) {
      const id = encodeModelKey(choice.connection, choice.model);
      const display = wire.modelNames?.[choice.model] ?? naturalName(choice.model);
      modelOptions.push({
        id,
        label: `${wire.name} · ${display === choice.model ? choice.model : `${display} (${choice.model})`}`,
      });
    }
  }
  if (currentModelKey !== "" && !modelOptions.some((opt) => opt.id === currentModelKey)) {
    modelOptions.push({
      id: currentModelKey,
      label: currentConnection === "" ? currentModel : `${currentConnection} · ${currentModel}`,
    });
  }

  const effortOptions: { id: string; label: string }[] = [
    {
      id: "",
      label: activeScope === "project" ? "Inherit global default" : "Model default",
    },
    ...REASONING_EFFORTS.map((effort) => ({
      id: effort,
      label: formatReasoningEffortLabel(effort),
    })),
  ];

  const applyDefaultModel = (key: string) => {
    const { connection, model } = decodeModelKey(key);
    const nextConn = model === "" ? null : connection || null;
    const nextModel = model === "" ? null : model;
    if (activeScope === "project" && projectPath != null) {
      const projectId = resolveProjectId(dial, projectPath) ?? projectPath;
      void run(() =>
        dial.control.projects.patch({
          projectId,
          defaultConnectionId: nextConn,
          defaultModel: nextModel,
        }),
      );
      return;
    }
    void run(() =>
      dial.control.kernel.patchConfig({
        defaultConnectionId: nextConn,
        defaultModel: nextModel,
      }),
    );
  };

  const applyDefaultEffort = (raw: string) => {
    const next = isReasoningEffort(raw) ? raw : null;
    if (activeScope === "project" && projectPath != null) {
      const projectId = resolveProjectId(dial, projectPath) ?? projectPath;
      void run(() => dial.control.projects.patch({ projectId, defaultReasoningEffort: next }));
      return;
    }
    void run(() => dial.control.kernel.patchConfig({ defaultReasoningEffort: next }));
  };

  if (flow != null) return flow;
  if (adding) return <AddModel onDone={() => setAdding(false)} />;

  return (
    <>
      <Notice message={notice} />
      <Success message={success} />
      <Group
        title="Defaults for new sessions"
        intro="Choose which model and reasoning depth new sessions start with when none is specified explicitly."
      >
        {projectPath != null ? (
          <div className="permission-scope">
            <span className="permission-scope-label">Editing defaults for</span>
            <ToggleButtonGroup
              aria-label="Defaults scope"
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={new Set([activeScope])}
              onSelectionChange={(keys) => {
                const [key] = [...keys];
                if (key === "global" || key === "project") setDefaultScope(key);
              }}
            >
              <ToggleButton id="global" className="permission-chip">
                Global
              </ToggleButton>
              <ToggleButton id="project" className="permission-chip">
                This project
              </ToggleButton>
            </ToggleButtonGroup>
          </div>
        ) : null}
        <div className="settings-pair">
          <DropdownSelect
            label="Default model"
            value={currentModelKey}
            isDisabled={!ready}
            options={modelOptions}
            onChange={(value) => applyDefaultModel(value == null ? "" : String(value))}
          />
          <DropdownSelect
            label="Default reasoning effort"
            value={currentEffort}
            isDisabled={!ready}
            options={effortOptions}
            onChange={(value) => applyDefaultEffort(value == null ? "" : String(value))}
          />
        </div>
      </Group>

      <Group
        title="Model providers"
        intro={
          models.length === 0
            ? "Connect an account or API key to supply chat and coding models."
            : "Off keeps a provider and its models out of new sessions."
        }
      >
        <div className="settings-actions">
          <Button variant="secondary" disabled={!ready} onClick={() => setAdding(true)}>
            Add provider
          </Button>
          {models.length > 0 ? (
            <Button
              variant="ghost"
              disabled={!ready}
              onClick={() => {
                setNotice("");
                void run(() => dial.control.connections.refreshAllModels({}));
              }}
            >
              Refresh all models
            </Button>
          ) : null}
        </div>
        {models.length === 0 ? <Empty>No model provider is connected.</Empty> : null}
        <div className="settings-list">
          {models.map(([id, spec]) => (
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
              onRefreshModels={(connectionId) => run(() => dial.control.connections.refreshModels({ connectionId }))}
            />
          ))}
        </div>
      </Group>
    </>
  );
});

const AddModel = observer(function AddModelView({ onDone }: { readonly onDone: () => void }) {
  const dial = useDial();
  const port = createConnectFlowPort(dial);
  const [start, setStart] = useState<ConnectStepStart | null>(null);
  const rows = providerRows(dial.kernel?.root.drivers, dial.kernel?.root.connections);
  const drivers = rows.map((row) => row.driver).join("\0");
  useEffect(() => {
    dial.look([], drivers === "" ? [] : [...new Set(drivers.split("\0"))]);
    return () => dial.look([], []);
  }, [dial, drivers]);
  if (start != null && port != null) {
    return <ConnectStep start={start} port={port} onDone={onDone} onCancel={() => setStart(null)} />;
  }
  return (
    <div className="settings-list">
      <Button variant="ghost" onClick={onDone}>
        Back
      </Button>
      {rows.length === 0 ? <Empty>Every offered model provider is already connected.</Empty> : null}
      {rows.map((row) => (
        <Button
          key={row.key}
          variant="ghost"
          className="settings-row items-start text-start [font-variant-caps:normal] tracking-normal"
          disabled={row.start == null || port == null}
          onClick={() => {
            if (row.start != null) setStart(row.start);
          }}
        >
          <span className="text-sm font-strong">{row.name}</span>
          <span className="text-sm text-muted">{shownName(row.hint, row.description)}</span>
        </Button>
      ))}
    </div>
  );
});
