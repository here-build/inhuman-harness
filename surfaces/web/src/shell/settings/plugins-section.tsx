import { useState } from "react";
import { ConfirmDeleteButton } from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { Checkbox } from "@inhuman.tools/harness-ui/primitives/checkbox";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { Empty, isDaemonReady, Notice, pluginsOf, runControl } from "./shared.js";
import { useDial } from "../../client/context.js";

const DEFAULT_PLUGINS = [
  {
    name: "tasks",
    npmName: "@inhuman.tools/plugin-tasks",
    description: "Session notebook pages with a frozen exam, and project promotion of an accepted task.",
  },
  {
    name: "fusion",
    npmName: "@inhuman.tools/plugin-fusion",
    description: "Session planner. One round-end note fuses the plan with a granted memory read.",
  },
  {
    name: "goal",
    npmName: "@inhuman.tools/plugin-goal",
    description: "Single-session goal. The foreground hook continues it. /goal is a command file.",
  },
  {
    name: "offload-tingle",
    npmName: "@inhuman.tools/plugin-offload-tingle",
    description: "Cited project memory. Writer commits; scout searches. SQLite is an optional adapter.",
  },
] as const;

/** Installed and bundled plugins management view. */
export const Plugins = observer(function PluginsView() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const localPlane = dial.local;
  const [notice, setNotice] = useState("");
  const [spec, setSpec] = useState("");
  const [busy, setBusy] = useState(false);
  const plugins = Object.values(pluginsOf(dial));
  const installedNames = new Set(plugins.map((plugin) => plugin.pluginName ?? ""));
  const installedNpm = new Set(plugins.map((plugin) => plugin.sourceNpm ?? ""));
  const missingDefaults = DEFAULT_PLUGINS.filter(
    (seed) => !installedNames.has(seed.name) && !installedNpm.has(seed.npmName),
  );
  const run = (plugin: string, patch: { enabled?: boolean; foreground?: boolean }) => {
    setNotice("");
    void runControl(ready, () => dial.control.plugins.patch({ plugin, ...patch })).then(setNotice);
  };
  const install = (targetSpec: string, clearDraft = false) => {
    let trimmed = targetSpec.trim();
    if (trimmed === "" && typeof window !== "undefined" && typeof window.prompt === "function") {
      trimmed = (window.prompt("Plugin package or local path:") ?? "").trim();
    }
    if (trimmed === "") {
      setNotice("Enter a plugin package or path to install.");
      return;
    }
    if (localPlane == null) {
      setNotice("Plugin installation is only available on the local daemon.");
      return;
    }
    setNotice("");
    setBusy(true);
    void runControl(ready, () => localPlane.plugins.install({ spec: trimmed }))
      .then((error) => {
        setNotice(error);
        if (error === "" && clearDraft) setSpec("");
        return undefined;
      })
      .finally(() => setBusy(false));
  };
  const remove = (plugin: string) => {
    if (localPlane == null) {
      setNotice("Plugin removal is only available on the local daemon.");
      return Promise.resolve();
    }
    setNotice("");
    setBusy(true);
    return runControl(ready, () => localPlane.plugins.remove({ plugin }))
      .then(setNotice)
      .finally(() => setBusy(false));
  };
  return (
    <>
      <Notice message={notice} />
      {localPlane == null ? (
        <p className="text-sm text-muted">Installing and removing plugins is available locally only.</p>
      ) : null}
      {plugins.length === 0 ? <Empty>No plugin is installed.</Empty> : null}
      <div className="settings-list">
        {plugins.map((plugin) => {
          const name = plugin.pluginName ?? "";
          const provenance = [plugin.sourceNpm, plugin.sourceVersion]
            .filter((part) => part != null && part !== "")
            .join(" ");
          return (
            <article key={name} className="settings-row">
              <div className="settings-row-main">
                <div className="settings-grow">
                  <p className="truncate text-sm font-strong">{name}</p>
                  {plugin.description ? <p className="truncate text-sm text-muted">{plugin.description}</p> : null}
                  {provenance !== "" ? (
                    <p className={`truncate text-sm ${plugin.description ? "text-subtle" : "text-muted"}`}>
                      {provenance}
                    </p>
                  ) : null}
                  {plugin.problem ? <p className="text-sm text-warning">{plugin.problem}</p> : null}
                </div>
              </div>
              <Checkbox
                isSelected={plugin.enabled !== false}
                isDisabled={!ready || name === "" || busy}
                aria-label={`${name} enabled`}
                onChange={(enabled) => run(name, { enabled })}
              >
                Enabled
              </Checkbox>
              <Checkbox
                isSelected={plugin.foreground !== false}
                isDisabled={!ready || name === "" || busy}
                aria-label={`${name} foreground bot`}
                onChange={(foreground) => run(name, { foreground })}
              >
                Foreground bot
              </Checkbox>
              <ConfirmDeleteButton
                label="Remove"
                ariaLabel={`Remove ${name}`}
                confirmLabel="Confirm"
                confirmAriaLabel={`Confirm removing ${name}`}
                disabled={!ready || localPlane == null || name === "" || busy}
                onConfirm={() => remove(name)}
              />
            </article>
          );
        })}
      </div>
      {missingDefaults.length > 0 ? (
        <div className="settings-list">
          {missingDefaults.map((seed) => (
            <article key={seed.npmName} className="settings-row">
              <div className="settings-row-main">
                <div className="settings-grow">
                  <p className="truncate text-sm font-strong">{seed.name}</p>
                  <p className="truncate text-sm text-muted">{seed.description}</p>
                  <p className="truncate text-sm text-subtle">{seed.npmName}</p>
                </div>
              </div>
              <Button
                variant="secondary"
                disabled={!ready || localPlane == null || busy}
                aria-label={`Install ${seed.name}`}
                onClick={() => install(seed.npmName)}
              >
                Install
              </Button>
            </article>
          ))}
        </div>
      ) : null}
      <div className="settings-grid">
        <TextField
          label="Package or path"
          className="col-span-full"
          value={spec}
          spellCheck={false}
          placeholder="@scope/plugin or file:///…"
          onChange={setSpec}
        />
      </div>
      <Button variant="secondary" disabled={!ready || localPlane == null || busy} onClick={() => install(spec, true)}>
        Install plugin
      </Button>
    </>
  );
});
