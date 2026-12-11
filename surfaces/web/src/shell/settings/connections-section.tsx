import { useEffect, useId, useState } from "react";
import {
  ConfirmDeleteButton,
  ReconnectDoorBlock,
  SettingsFactList,
  type SettingsFactItem,
  providerRows,
  type ConnectFlowPort,
  type ConnectInitialFlow,
  type ConnectStepStart,
  accountWindowLines,
  wireAccount,
} from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { Checkbox } from "@inhuman.tools/harness-ui/primitives/checkbox";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { useDial } from "../../client/context.js";
import { ConnectStep, createConnectFlowPort } from "../connect-step.js";
import {
  asText,
  ConnectionRow,
  downloadFace,
  downloadLine,
  downloadPercent,
  Empty,
  Group,
  isDaemonReady,
  isMcp,
  isRecord,
  isWebOnly,
  listedConnections,
  Notice,
  report,
  runControl,
  shownName,
  statusLabel,
  Success,
  useConnectionRun,
  useLiveToggle,
  type Conn,
} from "./shared.js";

/** Combined view of all configured model providers and MCP servers. */
export const AllConnections = observer(function AllConnectionsView() {
  const noticeId = useId();
  const { dial, ready, flowPort, notice, setNotice, success, run, reconnect, flow } = useConnectionRun();
  const [adding, setAdding] = useState<"" | "pick" | "model" | "mcp">("");
  const [endpoint, setEndpoint] = useState("");
  const [adopting, setAdopting] = useState(false);
  const [activeFlow, setActiveFlow] = useState<{
    readonly input: string;
    readonly flow: ConnectInitialFlow;
  } | null>(null);
  const rows = listedConnections(dial).filter(([, spec]) => !isWebOnly(spec));
  const closeAdd = () => {
    setAdding("");
    setEndpoint("");
  };
  if (flow != null) return flow;
  if (adding === "model") return <AddModel onDone={closeAdd} />;
  if (activeFlow != null && flowPort != null) {
    return (
      <ConnectStep
        key={activeFlow.flow.flowId}
        start={{ driver: "mcp-http", name: "", mcpInput: activeFlow.input }}
        port={flowPort}
        initialFlow={activeFlow.flow}
        submitLabel="Continue"
        onDone={() => {
          setActiveFlow(null);
          closeAdd();
        }}
        onCancel={() => setActiveFlow(null)}
      />
    );
  }
  const adoptMcp = () => {
    if (!ready || adopting || endpoint.trim() === "") return;
    const input = endpoint.trim();
    setNotice("");
    setAdopting(true);
    void dial.control.connections.create({ source: { kind: "mcp", input } }).then(
      (result) => {
        setAdopting(false);
        if (result.status === "needs_input") {
          setActiveFlow({
            input,
            flow: {
              flowId: result.flowId,
              step: result.step,
              ...(result.expiresAtMs === undefined ? {} : { expiresAtMs: result.expiresAtMs }),
            },
          });
          return undefined;
        }
        if (result.status === "cancelled") {
          setNotice("Cancelled.");
          return undefined;
        }
        closeAdd();
        return undefined;
      },
      (error: unknown) => {
        setAdopting(false);
        return report(setNotice, error);
      },
    );
  };
  return (
    <>
      <Notice id={noticeId} message={notice} />
      <Success message={success} />
      <div className="settings-actions">
        <Button
          variant="secondary"
          disabled={!ready}
          aria-expanded={adding !== ""}
          onClick={() => setAdding((open) => (open === "" ? "pick" : ""))}
        >
          Add connection
        </Button>
        {adding !== "" ? (
          <>
            <Button variant="ghost" onClick={() => setAdding("model")}>
              Model provider
            </Button>
            <Button
              variant="ghost"
              aria-current={adding === "mcp" ? "true" : undefined}
              onClick={() => setAdding("mcp")}
            >
              MCP server
            </Button>
          </>
        ) : null}
      </div>
      {adding === "mcp" ? (
        <div className="text-sm">
          <TextField
            label="URL or command"
            value={endpoint}
            inputClassName="mono"
            aria-describedby={notice === "" ? undefined : noticeId}
            placeholder="https://… or npx @scope/server"
            spellCheck={false}
            onChange={setEndpoint}
          />
          <Button className="mt-2" variant="secondary" disabled={adopting || endpoint.trim() === ""} onClick={adoptMcp}>
            Connect
          </Button>
        </div>
      ) : null}
      <p className="text-sm text-muted">
        {rows.length === 0 ? "No connection yet." : `${rows.length} connection${rows.length === 1 ? "" : "s"}.`}
      </p>
      <div className="settings-list">
        {rows.map(([id, spec]) => (
          <ConnectionCard
            key={id}
            id={id}
            spec={spec}
            disabled={!ready}
            onPatchEnabled={(connectionId, enabled) =>
              run(() => dial.control.connections.patch({ connectionId, enabled }))
            }
            onLogout={(connectionId) => run(() => dial.control.connections.logout({ connectionId }))}
            onDelete={(connectionId) => run(() => dial.control.connections.delete({ connectionId }))}
            onReconnect={reconnect}
            onRetryDownload={(connectionId) => run(() => dial.control.connections.refreshModels({ connectionId }))}
          />
        ))}
      </div>
      <RemoteAccess />
    </>
  );
});

type ParsedRemoteStatus = {
  readonly loggedIn?: boolean;
  readonly email?: string;
  readonly machineName?: string;
  readonly connected?: boolean;
  readonly lastError?: string;
};

const RemoteAccess = observer(function RemoteAccessView() {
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
      <Group title="Remote access">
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
    <Group title="Remote access">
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

const ConnectionCard = observer(function ConnectionCardView({
  id,
  spec,
  disabled,
  onPatchEnabled,
  onLogout,
  onDelete,
  onReconnect,
  onRetryDownload,
}: {
  readonly id: string;
  readonly spec: Conn;
  readonly disabled: boolean;
  readonly onPatchEnabled: (id: string, enabled: boolean) => Promise<string>;
  readonly onLogout: (id: string) => Promise<string>;
  readonly onDelete: (id: string) => Promise<string>;
  readonly onReconnect: (id: string, name: string) => Promise<void>;
  readonly onRetryDownload: (id: string) => Promise<string>;
}) {
  const driver = shownName(spec.driver?.name, "unknown");
  const account = wireAccount(spec, driver);
  const name = shownName(spec.name, id);
  const configuration = spec.configuration ?? {};
  const enabled = useLiveToggle(configuration.enabled !== false, (next) => onPatchEnabled(id, next));
  const [busy, setBusy] = useState(false);
  const act = (fn: () => Promise<string>) => {
    setBusy(true);
    void fn().then(() => setBusy(false));
  };
  const download = downloadFace(spec.live);
  const downloadActive = download != null && download.phase !== "ready";
  const status = !enabled.checked
    ? "Disabled"
    : downloadActive
      ? download.phase === "error"
        ? "Download failed"
        : "Downloading…"
      : account.needsAuth
        ? "Needs auth"
        : statusLabel(spec.readyState);
  const live = spec.live ?? {};
  const identity = isRecord(live.identity) ? live.identity : {};
  const tools = Array.isArray(live.tools) ? live.tools.length : null;
  const httpMcp = spec.driver?.name === "mcp-http" || spec.driver?.importPath === "mcp-http";
  const settings = Object.entries(configuration).filter(([key]) => key !== "secrets" && key !== "enabled");
  const facts: (readonly [string, string])[] = [
    ["Id", id],
    ["Driver", driver],
    ["Abilities", (spec.driver?.abilityClaim ?? []).join(", ")],
    ["Status", status],
    ["Signed in as", account.name],
    ["Email", asText(identity.email)],
    ["Plan", asText(identity.plan)],
    ["Key", asText(live.keyMask)],
    ["Balance", account.balance],
    [
      "Quota",
      accountWindowLines(account, Date.now())
        .map((line) => line.text)
        .join("; "),
    ],
    ["Tools", tools == null ? "" : String(tools)],
    ["Download", downloadActive ? downloadLine(download) : ""],
    ["Error", shownName(account.detail, asText(spec.error))],
  ];
  const factItems: SettingsFactItem[] = [
    ...facts.filter(([, value]) => value !== "").map(([label, value]) => ({ label, value })),
    ...settings.map(([key, value]) => ({
      key: `setting:${key}`,
      label: key,
      value: typeof value === "string" ? value : JSON.stringify(value),
      mono: true,
    })),
  ];
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-grow">
          <div className="text-sm font-strong">{name}</div>
          <div className={account.failed || download?.phase === "error" ? "text-sm text-danger" : "text-sm text-muted"}>
            {[driver, status, account.description].filter((part) => part !== "" && part !== "…").join(" · ")}
          </div>
        </div>
        <Checkbox isSelected={enabled.checked} isDisabled={disabled || busy} onChange={enabled.toggle}>
          Enabled
        </Checkbox>
      </div>
      {download?.phase === "downloading" ? (
        <div className="flex flex-col gap-1" role="status" aria-label={`${name} model download progress`}>
          <div className="text-sm text-muted">{downloadLine(download)}</div>
          <div className="h-1 w-full overflow-hidden rounded bg-black/10">
            <div
              className="h-full rounded bg-current transition-[width]"
              style={{ width: `${downloadPercent(download)}%` }}
            />
          </div>
        </div>
      ) : null}
      {download?.phase === "error" ? (
        <div className="settings-actions">
          <Button variant="secondary" disabled={disabled || busy} onClick={() => act(() => onRetryDownload(id))}>
            Retry download
          </Button>
        </div>
      ) : null}
      {account.failed ? (
        <ReconnectDoorBlock
          name={name}
          account={account}
          disabled={disabled || busy}
          onReconnect={() => onReconnect(id, name)}
        />
      ) : null}
      <SettingsFactList facts={factItems} />
      <div className="settings-actions">
        {httpMcp && !account.failed ? (
          <Button variant="ghost" disabled={disabled || busy} onClick={() => act(() => onLogout(id))}>
            Log out
          </Button>
        ) : null}
        <ConfirmDeleteButton
          label="Remove"
          ariaLabel={`Remove ${name}`}
          confirmLabel={`Remove ${name} and its secrets`}
          confirmAriaLabel={`Confirm removing ${name}`}
          disabled={disabled || busy}
          onConfirm={() => act(() => onDelete(id))}
        />
      </div>
    </div>
  );
});

/** Completion model provider connections management view. */
export const Connections = observer(function ConnectionsView() {
  const { dial, ready, notice, success, run, reconnect, flow } = useConnectionRun();
  const [adding, setAdding] = useState(false);
  const models = listedConnections(dial).filter(([, spec]) => !isMcp(spec) && !isWebOnly(spec));
  if (flow != null) return flow;
  if (adding) return <AddModel onDone={() => setAdding(false)} />;
  return (
    <>
      <Notice message={notice} />
      <Success message={success} />
      <div className="settings-actions">
        <Button variant="secondary" disabled={!ready} onClick={() => setAdding(true)}>
          Add a model
        </Button>
      </div>
      <p className="text-sm text-muted">
        {models.length === 0 ? "No model is connected." : "Off keeps a model out of new sessions."}
      </p>
      <div className="settings-list">
        {models.map(([id, spec]) => (
          <ConnectionRow
            key={id}
            id={id}
            spec={spec}
            disabled={!ready}
            onPatchEnabled={(connectionId, enabled) =>
              run(() => dial.control.connections.patch({ connectionId, enabled }))
            }
            onLogout={(connectionId) => run(() => dial.control.connections.logout({ connectionId }))}
            onDelete={(connectionId) => run(() => dial.control.connections.delete({ connectionId }))}
            onReconnect={reconnect}
          />
        ))}
      </div>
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
      {rows.length === 0 ? <Empty>Every offered model is already connected.</Empty> : null}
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
