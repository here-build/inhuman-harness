import { useEffect, useId, useState } from "react";
import { Switch, wireAccount, type ConnectInitialFlow } from "@inhuman.tools/harness-ui";
import { DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { observer } from "mobx-react-lite";

import {
  ConnectionRow,
  connectionsOf,
  Empty,
  Group,
  isWeb,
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
import { ConnectStep } from "../connect-step.js";

/** Kernel KV keys the daemon's web pick reads (server/drivers/web-search/types.ts). */
const SEARCH_PIN = "web-search-connection";
const EXTRACT_PIN = "web-extract-connection";
const KEYLESS_FALLBACK = "web.keyless_fallback";
const KEYLESS_ID = "web-keyless";
const NOUS_ID = "web-nous";

type DriverFace = {
  readonly name?: string;
  readonly description?: string;
  readonly abilityClaim?: readonly string[];
};

/** Web search and page extract: routing preferences and connected web providers. */
export const Web = observer(function WebView() {
  const noticeId = useId();
  const { dial, ready, flowPort, notice, setNotice, success, run, reconnect, flow } = useConnectionRun();
  const [adding, setAdding] = useState(false);
  const [adopting, setAdopting] = useState("");
  const [activeFlow, setActiveFlow] = useState<{
    readonly driver: string;
    readonly flow: ConnectInitialFlow;
  } | null>(null);
  const kvs = dial.kernel?.root.kvs ?? {};
  const rows = listedConnections(dial);
  const webRows = rows.filter(([, spec]) => isWeb(spec));
  const keyed = webRows.filter(([id, spec]) => isWebOnly(spec) && id !== KEYLESS_ID && id !== NOUS_ID);
  const nous = rows.find(([id]) => id === NOUS_ID);
  const search = usePin((kvs[SEARCH_PIN] ?? "").trim(), async (next) => {
    const err = await runControl(ready, () =>
      dial.control.kernel.patchConfig({ webSearchConnectionId: next === "" ? null : next }),
    );
    if (err !== "") setNotice(err);
    return err;
  });
  const extract = usePin((kvs[EXTRACT_PIN] ?? "").trim(), async (next) => {
    const err = await runControl(ready, () =>
      dial.control.kernel.patchConfig({ webExtractConnectionId: next === "" ? null : next }),
    );
    if (err !== "") setNotice(err);
    return err;
  });
  const fallback = useLiveToggle(kvs[KEYLESS_FALLBACK] !== "false", async (next) => {
    const err = await runControl(ready, () => dial.control.kernel.patchConfig({ webKeylessFallback: next }));
    if (err !== "") setNotice(err);
    return err;
  });
  const searchOthers = webRows.filter(
    ([id, spec]) => id !== KEYLESS_ID && spec.driver?.abilityClaim?.includes("web-search"),
  );
  const drivers = (dial.kernel?.root.drivers ?? {}) as Record<string, DriverFace | undefined>;
  const adoptedDrivers = new Set(Object.values(connectionsOf(dial)).map((spec) => spec.driver?.name ?? ""));
  const addable = Object.entries(drivers)
    .map(([key, driver]) => ({ key, driver, name: shownName(driver?.name, key) }))
    .filter(({ driver, name }) => {
      const can = driver?.abilityClaim ?? [];
      return (
        (can.includes("web-search") || can.includes("web-extract")) &&
        !can.includes("completion") &&
        name !== KEYLESS_ID &&
        name !== NOUS_ID &&
        !adoptedDrivers.has(name)
      );
    });
  const addableNames = addable.map(({ name }) => name).join("\0");
  useEffect(() => {
    dial.look([], addableNames === "" ? [] : addableNames.split("\0"));
    return () => dial.look([], []);
  }, [dial, addableNames]);
  const adopt = (driver: string) => {
    if (!ready || adopting !== "") return;
    setNotice("");
    setAdopting(driver);
    void dial.control.connections.create({ source: { kind: "driver", driver } }).then(
      (result) => {
        setAdopting("");
        if (result.status === "needs_input") {
          setActiveFlow({
            driver,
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
        setAdding(false);
        return undefined;
      },
      (error: unknown) => {
        setAdopting("");
        return report(setNotice, error);
      },
    );
  };
  if (flow != null) return flow;
  if (activeFlow != null && flowPort != null) {
    return (
      <ConnectStep
        key={activeFlow.flow.flowId}
        start={{ driver: activeFlow.driver, name: activeFlow.driver }}
        port={flowPort}
        initialFlow={activeFlow.flow}
        submitLabel="Continue"
        onDone={() => {
          setActiveFlow(null);
          setAdding(false);
        }}
        onCancel={() => setActiveFlow(null)}
      />
    );
  }
  return (
    <>
      <Notice id={noticeId} message={notice} />
      <Success message={success} />
      <Group
        title="Routing"
        intro="Choose who handles web search and page extraction. Auto prefers a provider with your own API key, then Nous gateway, then public free tiers."
      >
        <PinSelect label="Search provider" pin={search} ability="web-search" rows={webRows} disabled={!ready} />
        <PinSelect label="Extract provider" pin={extract} ability="web-extract" rows={webRows} disabled={!ready} />
      </Group>
      <Group
        title="Web providers"
        intro="Connect dedicated search or scraping API keys, or rely on built-in fallbacks."
      >
        <div className="settings-actions">
          <Button
            variant="secondary"
            disabled={!ready}
            aria-expanded={adding}
            onClick={() => setAdding((open) => !open)}
          >
            Add web provider
          </Button>
        </div>
        {adding ? (
          <div className="settings-list">
            {addable.length === 0 ? <Empty>Every supported web provider is already connected.</Empty> : null}
            {addable.map(({ key, driver, name }) => (
              <Button
                key={key}
                variant="ghost"
                className="settings-row items-start text-start [font-variant-caps:normal] tracking-normal"
                disabled={!ready || adopting !== ""}
                onClick={() => adopt(name)}
              >
                <span className="text-sm font-strong">{name}</span>
                <span className="text-sm text-muted">{shownName(driver?.description, "Connect with API key")}</span>
              </Button>
            ))}
          </div>
        ) : null}
        <div className="settings-list">
          {keyed.map(([id, spec]) => (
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
          {nous != null ? (
            <NousRow
              id={nous[0]}
              spec={nous[1]}
              disabled={!ready}
              onPatchEnabled={(connectionId, enabled) =>
                run(() => dial.control.connections.patch({ connectionId, enabled }))
              }
              onReconnect={reconnect}
            />
          ) : null}
          <div className="settings-row">
            <div className="settings-row-main">
              <div className="settings-grow">
                <div className="text-sm font-strong">Public free tiers</div>
                <div className="text-sm text-muted">
                  Built-in free tiers across Exa, Parallel, Firecrawl, Keenable, and Tavily. No API key needed.
                </div>
              </div>
              <Switch isSelected={fallback.checked} isDisabled={!ready} onChange={() => fallback.toggle()}>
                Use as fallback
              </Switch>
            </div>
            {!fallback.checked && searchOthers.length === 0 ? (
              <Notice message="No other web provider is connected. Web search and page extraction will fail until you connect a provider or enable fallback." />
            ) : null}
          </div>
        </div>
      </Group>
    </>
  );
});

/** The select moves immediately; the kernel KV replaces it when the write lands. */
function usePin(live: string, write: (value: string) => Promise<string>) {
  const [override, setOverride] = useState<string | null>(null);
  useEffect(() => {
    if (override !== null && override === live) setOverride(null);
  }, [live, override]);
  const value = override ?? live;
  return {
    value,
    choose: (next: string) => {
      setOverride(next);
      void write(next).then((error) => {
        if (error !== "") setOverride(null);
        return undefined;
      });
    },
  };
}

function PinSelect({
  label,
  pin,
  ability,
  rows,
  disabled,
}: {
  readonly label: string;
  readonly pin: { readonly value: string; readonly choose: (next: string) => void };
  readonly ability: "web-search" | "web-extract";
  readonly rows: readonly (readonly [string, Conn])[];
  readonly disabled: boolean;
}) {
  const candidates = rows.filter(([, spec]) => spec.driver?.abilityClaim?.includes(ability));
  const options = [
    { id: "", label: "Auto" },
    ...candidates.map(([id, spec]) => ({
      id,
      label: id === KEYLESS_ID ? "Public free tiers" : shownName(spec.name, id),
    })),
  ];
  if (pin.value !== "" && !candidates.some(([id]) => id === pin.value)) {
    options.push({ id: pin.value, label: `${pin.value} (not connected)` });
  }
  return (
    <DropdownSelect
      label={label}
      className="col-span-full"
      value={pin.value}
      isDisabled={disabled}
      onChange={(value) => pin.choose(value == null ? "" : String(value))}
      options={options}
    />
  );
}

const NousRow = observer(function NousRowView({
  id,
  spec,
  disabled,
  onPatchEnabled,
  onReconnect,
}: {
  readonly id: string;
  readonly spec: Conn;
  readonly disabled: boolean;
  readonly onPatchEnabled: (id: string, enabled: boolean) => Promise<string>;
  readonly onReconnect: (id: string, name: string) => Promise<void>;
}) {
  const account = wireAccount(spec, spec.driver?.name ?? "nous");
  const enabled = useLiveToggle(spec.configuration?.enabled !== false, (next) => onPatchEnabled(id, next));
  const needsSignIn = account.needsAuth || account.failed || spec.readyState === "failed";
  return (
    <div className="settings-row">
      <div className="settings-row-main">
        <div className="settings-grow">
          <div className="text-sm font-strong">Nous gateway</div>
          <div className={`text-sm ${account.failed ? "text-danger" : "text-muted"}`}>
            Uses your Nous Portal sign-in · {statusLabel(spec.readyState)}
          </div>
        </div>
        <Switch
          isSelected={enabled.checked}
          isDisabled={disabled}
          aria-label="Nous gateway"
          onChange={() => enabled.toggle()}
        />
      </div>
      {needsSignIn ? (
        <div className="settings-actions">
          <Button variant="secondary" disabled={disabled} onClick={() => void onReconnect(id, "Nous gateway")}>
            {account.needsAuth ? "Sign in" : "Reconnect"}
          </Button>
        </div>
      ) : null}
    </div>
  );
});
