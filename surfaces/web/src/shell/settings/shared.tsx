import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Button,
  ConfirmDeleteButton,
  ReconnectDoorBlock,
  SettingsFactList,
  Switch,
  accountWindowLines,
  mcpLoginLine,
  wireAccount,
  type ConnectInitialFlow,
  type SettingsFactItem,
} from "@inhuman.tools/harness-ui";
import { Checkbox } from "@inhuman.tools/harness-ui/primitives/checkbox";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import type { FlowStep } from "@inhuman.tools/rpc-core/flow";
import { observer } from "mobx-react-lite";

import { useDial } from "../../client/context.js";
import { ConnectStep, createConnectFlowPort } from "../connect-step.js";

export const SECTIONS = [
  ["models", "Models", "Providers"],
  ["memory", "Memory & Auxiliary", "Providers"],
  ["web", "Web", "Providers"],
  ["mcp", "MCP", "Extensions"],
  ["plugins", "Plugins", "Extensions"],
  ["skills", "Skills", "Extensions"],
  ["bots", "Bots", "Extensions"],
  ["permissions", "Permissions", "Policy & Runtime"],
  ["runtime", "Runtime & Interface", "Policy & Runtime"],
] as const;

export type Section = (typeof SECTIONS)[number][0];

export type Conn = {
  readonly name?: string;
  readonly readyState?: string | null;
  readonly error?: string;
  readonly configuration?: { readonly [key: string]: unknown };
  readonly live?: {
    readonly auth?: unknown;
    readonly identity?: unknown;
    readonly keyMask?: unknown;
    readonly account?: unknown;
    readonly tools?: unknown;
    readonly models?: unknown;
    readonly decisionModels?: unknown;
    readonly capabilities?: unknown;
    readonly decision?: unknown;
    readonly download?: unknown;
  };
  readonly driver?: {
    readonly name?: string;
    readonly importPath?: string;
    readonly abilityClaim?: readonly string[];
  } | null;
};

export type PluginFace = {
  readonly pluginName?: string;
  readonly description?: string;
  readonly sourceNpm?: string;
  readonly sourceVersion?: string;
  readonly enabled?: boolean;
  readonly foreground?: boolean;
  readonly hasForegroundBot?: boolean;
  readonly problem?: string | null;
};

export type BotFace = {
  readonly name?: string;
  readonly description?: string;
  readonly instructions?: unknown;
  readonly recipeScope?: string;
  readonly tools?: readonly string[];
  readonly skills?: readonly string[];
  readonly keepAlive?: boolean;
  readonly mcpJson?: string;
  readonly error?: string | null;
};

export type ActiveFlow = {
  readonly flowId: string;
  readonly step: FlowStep;
  readonly expiresAtMs?: number;
};

type Reconnecting = { readonly id: string; readonly name: string; readonly flow: ConnectInitialFlow };

export type DecisionLiveInfo = {
  readonly protocol: string;
  readonly native: boolean;
  readonly features: readonly string[];
  readonly endpointUrl?: string;
};

const DECISION_PROTOCOL_LABELS: Readonly<Record<string, string>> = {
  jev: "Jev / SystemOne",
  "openai-decisions": "OpenAI Decisions",
  "gemini-decisions": "Gemini Decisions",
  "levanto-sage": "Levanto Sage",
  "chat-completions": "Chat completions",
};

export function formatDecisionProtocolLabel(protocol: string): string {
  return DECISION_PROTOCOL_LABELS[protocol] ?? protocol;
}

export function parseDecisionLive(raw: unknown): DecisionLiveInfo | undefined {
  if (!isRecord(raw)) return undefined;
  const protocol = asText(raw.protocol);
  if (protocol === "") return undefined;
  const native = raw.native === true;
  const features = Array.isArray(raw.features)
    ? raw.features.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  const endpointUrl = asText(raw.endpointUrl);
  return {
    protocol,
    native,
    features,
    ...(endpointUrl === "" ? {} : { endpointUrl }),
  };
}

export function decisionModelsOf(spec: Conn | undefined): string[] {
  const raw = spec?.live?.decisionModels;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

export function capabilitiesOf(spec: Conn | undefined): string[] {
  const raw = spec?.live?.capabilities;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim() !== "");
}

export function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isDaemonReady(dial: ReturnType<typeof useDial>): boolean {
  return dial.kernelConnected && dial.link == null;
}

export function connectionsOf(dial: ReturnType<typeof useDial>): Readonly<Record<string, Conn>> {
  return dial.kernelView.connections as Readonly<Record<string, Conn>>;
}

export function listedConnections(dial: ReturnType<typeof useDial>): (readonly [string, Conn])[] {
  return Object.entries(connectionsOf(dial)).filter(([id]) => !id.startsWith("__"));
}

export function pluginsOf(dial: ReturnType<typeof useDial>): Readonly<Record<string, PluginFace>> {
  return dial.kernelView.plugins as Readonly<Record<string, PluginFace>>;
}

export function botsOf(
  view: { readonly bots?: Readonly<Record<string, BotFace>> } | null | undefined,
): Readonly<Record<string, BotFace>> {
  return view?.bots ?? {};
}

export function openProject(dial: ReturnType<typeof useDial>): string | null {
  const target = dial.requestedTarget;
  if (target.kind === "project" || target.kind === "project-session") return target.path;
  return dial.projectView?.path ?? null;
}

export function isMcp(spec: Conn): boolean {
  return spec.driver?.abilityClaim?.includes("mcp") === true;
}

/** A connection that serves web search or page extract, possibly among other abilities. */
export function isWeb(spec: Conn): boolean {
  const can = spec.driver?.abilityClaim ?? [];
  return can.includes("web-search") || can.includes("web-extract");
}

/** Web-only connections live in the Web section, not the model or MCP lists. */
export function isWebOnly(spec: Conn): boolean {
  const can = spec.driver?.abilityClaim ?? [];
  return isWeb(spec) && !can.includes("completion") && !can.includes("mcp");
}

/** Auxiliary-only connections (local-ml weights, dedicated embedding/decision endpoints) live in Memory & Auxiliary. */
export function isAuxiliaryOnly(spec: Conn): boolean {
  const can = spec.driver?.abilityClaim ?? [];
  if (spec.driver?.name === "local-ml" || spec.driver?.name === "auxiliary-api") {
    return !can.includes("completion");
  }
  return can.length > 0 && !can.includes("completion") && !can.includes("mcp") && !isWeb(spec);
}

/** Completion model connections shown in Models. */
export function isModelProvider(spec: Conn): boolean {
  return !isMcp(spec) && !isWebOnly(spec) && !isAuxiliaryOnly(spec);
}

export function connectionDetail(
  account: { readonly description: string; readonly balance: string },
  state: string | null | undefined,
): string {
  const who = account.description === "…" ? "" : account.description;
  const line = [who, account.balance].filter((part) => part !== "").join(" · ");
  return line !== "" ? line : statusLabel(state);
}

export type DownloadFace = {
  readonly phase: "downloading" | "ready" | "error";
  readonly completedBytes: number;
  readonly totalBytes: number;
  readonly currentFile: string;
  readonly error: string;
};

/** Narrows `spec.live.download`, the local-ml background weights download self-report. */
export function downloadFace(live: Conn["live"]): DownloadFace | null {
  const raw = live?.download;
  if (!isRecord(raw)) return null;
  const phase = raw.phase;
  if (phase !== "downloading" && phase !== "ready" && phase !== "error") return null;
  return {
    phase,
    completedBytes: typeof raw.completedBytes === "number" ? raw.completedBytes : 0,
    totalBytes: typeof raw.totalBytes === "number" ? raw.totalBytes : 0,
    currentFile: typeof raw.currentFile === "string" ? raw.currentFile : "",
    error: typeof raw.error === "string" ? raw.error : "",
  };
}

export function downloadPercent(download: DownloadFace): number {
  return download.totalBytes > 0 ? Math.min(100, Math.floor((download.completedBytes / download.totalBytes) * 100)) : 0;
}

export function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function downloadLine(download: DownloadFace): string {
  if (download.phase === "error") return `Download failed: ${shownName(download.error, "unknown error")}`;
  const size =
    download.totalBytes > 0 ? ` · ${formatGiB(download.completedBytes)} / ${formatGiB(download.totalBytes)}` : "";
  const file = download.currentFile !== "" ? ` · ${download.currentFile}` : "";
  return `Downloading weights · ${downloadPercent(download)}%${size}${file}`;
}

export function statusLabel(state: string | null | undefined): string {
  const value = shownName(state, "idle");
  if (value === "ready") return "Ready";
  if (value === "bootstrapping" || value === "connecting") return "Connecting";
  if (value === "failed") return "Failed";
  if (value === "idle") return "Idle";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export function splitList(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

export function asText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function shownName(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? "";
  return trimmed === "" ? fallback : trimmed;
}

/** Run an HTTP oRPC v2 action when the daemon is connected, returning `""` on success or an error message. */
export async function runControl(ready: boolean, action: () => Promise<unknown>): Promise<string> {
  if (!ready) return "The daemon is not connected.";
  try {
    await action();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "Not accepted.";
  }
}

export function report(setNotice: (message: string) => void, error: unknown): undefined {
  setNotice(error instanceof Error ? error.message : "Not accepted.");
  return undefined;
}

export function Group({
  title,
  intro,
  children,
}: {
  readonly title: string;
  readonly intro?: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="settings-group">
      <div>
        <h3 className="settings-group-title">{title}</h3>
        {intro == null || intro === "" ? null : <p className="settings-group-intro">{intro}</p>}
      </div>
      {children}
    </section>
  );
}

export function Field({
  label,
  value,
  placeholder,
  numeric = false,
  disabled = false,
  onChange,
  onCommit,
}: {
  readonly label: string;
  readonly value: string;
  readonly placeholder?: string;
  readonly numeric?: boolean;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
  readonly onCommit?: () => void;
}) {
  return (
    <TextField
      className="col-span-full"
      label={label}
      value={value}
      placeholder={placeholder}
      isDisabled={disabled}
      spellCheck={false}
      inputMode={numeric ? "numeric" : undefined}
      onChange={onChange}
      onBlur={onCommit}
      onKeyDown={
        onCommit == null
          ? undefined
          : (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onCommit();
              }
            }
      }
    />
  );
}

export function Check({
  label,
  checked,
  onChange,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
}) {
  return (
    <Checkbox isSelected={checked} onChange={onChange}>
      {label}
    </Checkbox>
  );
}

export function Notice({ id, message }: { readonly id?: string; readonly message: string }) {
  if (message === "") return null;
  return (
    <div id={id} className="settings-notice" role="status">
      <span aria-hidden="true" className="settings-notice-glyph">
        !
      </span>
      <span>{message}</span>
    </div>
  );
}

export function Success({ message }: { readonly message: string }) {
  if (message === "") return null;
  return (
    <p className="text-sm text-muted" role="status">
      {message}
    </p>
  );
}

export function Empty({ children }: { readonly children: ReactNode }) {
  return <p className="text-sm text-subtle">{children}</p>;
}

/** The switch moves immediately. The kernel value replaces it when the write lands. */
export function useLiveToggle(live: boolean, apply: (next: boolean) => Promise<string>) {
  const [override, setOverride] = useState<boolean | null>(null);
  useEffect(() => {
    if (override !== null && override === live) setOverride(null);
  }, [live, override]);
  const checked = override ?? live;
  return {
    checked,
    toggle: () => {
      const next = !checked;
      setOverride(next);
      void apply(next).then((error) => {
        if (error !== "") setOverride(null);
        return undefined;
      });
    },
  };
}

export function useConnectionRun() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const flowPort = createConnectFlowPort(dial);
  const [notice, setNotice] = useState("");
  const [success, setSuccess] = useState("");
  const [reconnecting, setReconnecting] = useState<Reconnecting | null>(null);
  /** Re-runs the driver's sign-in for one connection via `control.connections.startAuth` + typed FlowSteps. */
  const reconnect = useCallback(
    (id: string, name: string): Promise<void> => {
      setNotice("");
      setSuccess("");
      if (!ready || flowPort == null) {
        setNotice("The daemon is not connected.");
        return Promise.resolve();
      }
      return flowPort.startAuth(id).then(
        (result) => {
          if (result.status === "needs_input") {
            setReconnecting({
              id,
              name,
              flow: {
                flowId: result.flowId,
                step: result.step,
                ...(result.expiresAtMs === undefined ? {} : { expiresAtMs: result.expiresAtMs }),
              },
            });
          } else if (result.status === "cancelled") {
            setNotice(`Reconnect of ${name} was cancelled. It stays signed out.`);
          } else {
            setSuccess(`${name} is connected again.`);
          }
          return undefined;
        },
        (error: unknown) => {
          setNotice(`Couldn’t reconnect ${name}: ${error instanceof Error ? error.message : "not accepted."}`);
          return undefined;
        },
      );
    },
    [ready, flowPort],
  );
  const flow =
    reconnecting != null && flowPort != null ? (
      <div className="settings-list">
        <p className="text-sm font-strong">Reconnecting {reconnecting.name}</p>
        <p className="text-sm text-muted">Follow the steps below. The connection keeps its settings and id.</p>
        <ConnectStep
          key={reconnecting.flow.flowId}
          start={{ driver: "", name: reconnecting.name, reconnect: reconnecting.id }}
          port={flowPort}
          initialFlow={reconnecting.flow}
          submitLabel="Continue"
          onDone={() => {
            setSuccess(`${reconnecting.name} is connected again.`);
            setReconnecting(null);
          }}
          onCancel={() => {
            setNotice(`Reconnect of ${reconnecting.name} was cancelled. It stays signed out.`);
            setReconnecting(null);
          }}
        />
      </div>
    ) : null;
  const run = useCallback(
    async (action: () => Promise<unknown>): Promise<string> => {
      setNotice("");
      const error = await runControl(ready, action);
      setNotice(error);
      return error;
    },
    [ready],
  );
  return { dial, ready, flowPort, notice, setNotice, success, run, reconnect, flow };
}

export function buildConnectionFacts(id: string, spec: Conn, enabled: boolean): SettingsFactItem[] {
  const driver = shownName(spec.driver?.name, "unknown");
  const account = wireAccount(spec, driver);
  const configuration = spec.configuration ?? {};
  const download = downloadFace(spec.live);
  const downloadActive = download != null && download.phase !== "ready";
  const status = !enabled
    ? "Disabled"
    : downloadActive
      ? download.phase === "error"
        ? "Download failed"
        : "Downloading…"
      : account.needsAuth
        ? "Needs sign-in"
        : statusLabel(spec.readyState);
  const live = spec.live ?? {};
  const identity = isRecord(live.identity) ? live.identity : {};
  const tools = Array.isArray(live.tools) ? live.tools.length : null;
  const models = Array.isArray(live.models)
    ? live.models.filter((item): item is string => typeof item === "string" && item.trim() !== "")
    : [];
  const decisionModels = decisionModelsOf(spec);
  const capabilities = capabilitiesOf(spec);
  const decision = parseDecisionLive(live.decision);
  const decisionSummary =
    decision === undefined
      ? ""
      : `${decision.native ? "Native" : "Simulated"} ${formatDecisionProtocolLabel(decision.protocol)}${
          decision.features.length > 0 ? ` (${decision.features.join(", ")})` : ""
        }`;
  const settings = Object.entries(configuration).filter(([key]) => key !== "secrets" && key !== "enabled");
  const facts: (readonly [string, string])[] = [
    ["Connection ID", id],
    ["Driver", driver],
    ["Status", status],
    ["Capabilities", capabilities.join(", ")],
    ["Decision protocol", decisionSummary],
    ["Signed in as", account.name],
    ["Email", asText(identity.email)],
    ["Plan", asText(identity.plan)],
    ["API key", asText(live.keyMask)],
    ["Balance", account.balance],
    [
      "Quota",
      accountWindowLines(account, Date.now())
        .map((line) => line.text)
        .join("; "),
    ],
    [
      "Models",
      models.length === 0 ? "" : `${models.length} (${models.slice(0, 5).join(", ")}${models.length > 5 ? ", …" : ""})`,
    ],
    [
      "Decision models",
      decisionModels.length === 0
        ? ""
        : `${decisionModels.length} (${decisionModels.slice(0, 5).join(", ")}${decisionModels.length > 5 ? ", …" : ""})`,
    ],
    ["Tools", tools == null ? "" : String(tools)],
    ["Download", downloadActive ? downloadLine(download) : ""],
    ["Error", shownName(account.detail, asText(spec.error))],
  ];
  return [
    ...facts.filter(([, value]) => value !== "").map(([label, value]) => ({ label, value })),
    ...settings.map(([key, value]) => ({
      key: `setting:${key}`,
      label: key,
      value: typeof value === "string" ? value : JSON.stringify(value),
      mono: true,
    })),
  ];
}

export const ConnectionRow = observer(function ConnectionRowView({
  id,
  spec,
  mcp = false,
  showFacts = false,
  disabled,
  extraActions,
  extraBody,
  onPatchEnabled,
  onLogout,
  onDelete,
  onReconnect,
  onRefreshModels,
}: {
  readonly id: string;
  readonly spec: Conn;
  readonly mcp?: boolean;
  readonly showFacts?: boolean;
  readonly disabled: boolean;
  readonly extraActions?: ReactNode;
  readonly extraBody?: ReactNode;
  readonly onPatchEnabled: (id: string, enabled: boolean) => Promise<string>;
  readonly onLogout: (id: string) => Promise<string>;
  readonly onDelete: (id: string) => Promise<string>;
  readonly onReconnect: (id: string, name: string) => Promise<void>;
  readonly onRefreshModels?: (id: string) => Promise<string>;
}) {
  const account = wireAccount(spec, spec.driver?.name ?? "");
  const name = shownName(spec.name, id);
  const download = downloadFace(spec.live);
  const downloadActive = download != null && download.phase !== "ready";
  const detail = mcp
    ? mcpLoginLine(spec, name)
    : downloadActive
      ? downloadLine(download)
      : connectionDetail(account, spec.readyState);
  const failed = account.failed || download?.phase === "error";
  const enabled = useLiveToggle(spec.configuration?.enabled !== false, (next) => onPatchEnabled(id, next));
  const [busy, setBusy] = useState(false);
  const act = (fn: () => Promise<string>) => {
    setBusy(true);
    return fn().then((error) => {
      setBusy(false);
      return error;
    });
  };
  const facts = showFacts ? buildConnectionFacts(id, spec, enabled.checked) : [];
  const row = (
    <article className="settings-row">
      <div className="settings-row-main">
        <div className="settings-grow">
          <p className="truncate text-sm font-strong">{name}</p>
          <p className={`truncate text-sm ${failed ? "text-danger" : "text-muted"}`}>{detail}</p>
        </div>
        <Switch
          isSelected={enabled.checked}
          isDisabled={disabled || busy}
          aria-label={`${name}, ${detail}`}
          onChange={() => enabled.toggle()}
        />
      </div>
      {download?.phase === "downloading" ? (
        <div className="flex flex-col gap-1" role="status" aria-label={`${name} model download progress`}>
          <div className="text-xs text-muted">{downloadLine(download)}</div>
          <div className="h-1 w-full overflow-hidden rounded bg-black/10">
            <div
              className="h-full rounded bg-current transition-[width]"
              style={{ width: `${downloadPercent(download)}%` }}
            />
          </div>
        </div>
      ) : null}
      {extraBody}
      {facts.length > 0 ? <SettingsFactList facts={facts} /> : null}
      <div className="settings-actions">
        {download?.phase === "error" && onRefreshModels != null ? (
          <Button variant="secondary" disabled={disabled || busy} onClick={() => void act(() => onRefreshModels(id))}>
            Retry download
          </Button>
        ) : null}
        {onRefreshModels != null && download == null && !mcp ? (
          <Button
            variant="ghost"
            disabled={disabled || busy || !enabled.checked}
            aria-label={`Refresh models for ${name}`}
            onClick={() => void act(() => onRefreshModels(id))}
          >
            Refresh models
          </Button>
        ) : null}
        {mcp ? (
          <Button
            variant={account.failed ? "secondary" : "ghost"}
            disabled={disabled || busy}
            aria-label={account.failed ? `Log in to ${name}` : `Log out of ${name}`}
            onClick={() => (account.failed ? void onReconnect(id, name) : void act(() => onLogout(id)))}
          >
            {account.failed ? "Log in" : "Log out"}
          </Button>
        ) : null}
        {extraActions}
        <ConfirmDeleteButton
          ariaLabel={`Delete ${name}`}
          confirmAriaLabel={`Confirm deleting ${name}`}
          disabled={disabled || busy}
          onConfirm={() => act(() => onDelete(id))}
        />
      </div>
    </article>
  );
  if (!account.failed) return row;
  return (
    <div className="flex flex-col gap-2">
      {row}
      <ReconnectDoorBlock
        name={name}
        account={account}
        disabled={disabled || busy}
        onReconnect={() => onReconnect(id, name)}
      />
    </div>
  );
});
