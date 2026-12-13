import { useState } from "react";
import { ConfirmDeleteButton, Switch } from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { Empty, Group, isDaemonReady, Notice, pluginsOf, runControl, type PluginFace } from "./shared.js";
import { useDial } from "../../client/context.js";

const DEFAULT_PLUGINS = [
  {
    name: "tasks",
    npmName: "@inhuman.tools/plugin-tasks",
    hasForegroundBot: true,
    description: "Structured task checklist for the session with verification criteria and promotion to project tasks.",
  },
  {
    name: "fusion",
    npmName: "@inhuman.tools/plugin-fusion",
    hasForegroundBot: true,
    description:
      "Maintains a live session plan and pulls relevant project memory at the end of each round. Adds /plan.",
  },
  {
    name: "goal",
    npmName: "@inhuman.tools/plugin-goal",
    hasForegroundBot: true,
    description: "Keeps the agent working toward a session goal across turns until finished or blocked. Adds /goal.",
  },
  {
    name: "offload-tingle",
    npmName: "@inhuman.tools/plugin-offload-tingle",
    hasForegroundBot: false,
    description: "Persistent project memory backed by source citations for saving and searching codebase facts.",
  },
] as const;

const LEGACY_DESCRIPTIONS = new Set([
  "Session notebook pages with a frozen exam, and project promotion of an accepted task.",
  "Session planner. One round-end note fuses the plan with a granted memory read.",
  "Single-session goal. The foreground hook continues it. /goal is a command file.",
  "Cited project memory. Writer commits; scout searches. SQLite is an optional adapter.",
  "Cited project memory. Programmatic InhumanPlugin with SQLite FTS5 MCP or pluggable backend, plus Scheme state adapter.",
]);

function pluginDescription(plugin: PluginFace): string {
  const raw = (plugin.description ?? "").trim();
  const seed = DEFAULT_PLUGINS.find((item) => item.name === plugin.pluginName || item.npmName === plugin.sourceNpm);
  if (seed != null && (raw === "" || LEGACY_DESCRIPTIONS.has(raw))) return seed.description;
  return raw;
}

function pluginHasForegroundBot(plugin: PluginFace): boolean {
  if (typeof plugin.hasForegroundBot === "boolean") return plugin.hasForegroundBot;
  const seed = DEFAULT_PLUGINS.find((item) => item.name === plugin.pluginName || item.npmName === plugin.sourceNpm);
  return seed?.hasForegroundBot ?? false;
}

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
    const trimmed = targetSpec.trim();
    if (trimmed === "") {
      setNotice("Enter an npm package name or local file:// path to install.");
      return;
    }
    if (localPlane == null) {
      setNotice("Installing plugins is only available on a local daemon.");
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
      setNotice("Removing plugins is only available on a local daemon.");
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
      <Group
        title="Installed plugins"
        intro={
          localPlane == null
            ? "Enable or disable loaded plugins. Installing or removing packages requires a local daemon."
            : "Plugins extend sessions with commands, memory stores, tools, and optional assistant behaviors."
        }
      >
        {plugins.length === 0 ? <Empty>No plugin is installed.</Empty> : null}
        <div className="settings-list">
          {plugins.map((plugin) => {
            const name = plugin.pluginName ?? "";
            const description = pluginDescription(plugin);
            const provenance = [plugin.sourceNpm, plugin.sourceVersion]
              .filter((part) => part != null && part !== "")
              .join(" ");
            const isEnabled = plugin.enabled !== false;
            const showForeground = pluginHasForegroundBot(plugin);
            return (
              <article key={name} className="settings-row">
                <div className="settings-row-main">
                  <div className="settings-grow">
                    <p className="truncate text-sm font-strong">{name}</p>
                    {description !== "" ? <p className="text-sm text-muted">{description}</p> : null}
                    {provenance !== "" ? (
                      <p className={`truncate text-xs ${description !== "" ? "text-subtle" : "text-muted"}`}>
                        {provenance}
                      </p>
                    ) : null}
                    {plugin.problem ? <p className="text-sm text-warning">{plugin.problem}</p> : null}
                  </div>
                  <Switch
                    isSelected={isEnabled}
                    isDisabled={!ready || name === "" || busy}
                    aria-label={`${name} enabled`}
                    onChange={(enabled) => run(name, { enabled })}
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {showForeground ? (
                    <Switch
                      isSelected={plugin.foreground !== false}
                      isDisabled={!ready || !isEnabled || name === "" || busy}
                      aria-label={`${name} foreground bot`}
                      onChange={(foreground) => run(name, { foreground })}
                    >
                      <span className="text-xs text-muted">Attach foreground bot to main agent</span>
                    </Switch>
                  ) : (
                    <span />
                  )}
                  <ConfirmDeleteButton
                    label="Remove"
                    ariaLabel={`Remove ${name}`}
                    confirmLabel="Confirm"
                    confirmAriaLabel={`Confirm removing ${name}`}
                    disabled={!ready || localPlane == null || name === "" || busy}
                    onConfirm={() => remove(name)}
                  />
                </div>
              </article>
            );
          })}
        </div>
      </Group>

      {missingDefaults.length > 0 ? (
        <Group title="Available built-in plugins" intro="Standard harness plugins ready to install in one click.">
          <div className="settings-list">
            {missingDefaults.map((seed) => (
              <article key={seed.npmName} className="settings-row">
                <div className="settings-row-main">
                  <div className="settings-grow">
                    <p className="truncate text-sm font-strong">{seed.name}</p>
                    <p className="text-sm text-muted">{seed.description}</p>
                    <p className="truncate text-xs text-subtle">{seed.npmName}</p>
                  </div>
                  <Button
                    variant="secondary"
                    disabled={!ready || localPlane == null || busy}
                    aria-label={`Install ${seed.name}`}
                    onClick={() => install(seed.npmName)}
                  >
                    Install
                  </Button>
                </div>
              </article>
            ))}
          </div>
        </Group>
      ) : null}

      {localPlane != null ? (
        <Group title="Install custom plugin" intro="Install from an npm package specifier or a local directory URL.">
          <TextField
            label="Package or path"
            className="col-span-full"
            value={spec}
            spellCheck={false}
            placeholder="@scope/plugin or file:///path/to/plugin"
            onChange={setSpec}
          />
          <div className="settings-actions">
            <Button
              variant="secondary"
              disabled={!ready || busy || spec.trim() === ""}
              onClick={() => install(spec, true)}
            >
              Install plugin
            </Button>
          </div>
        </Group>
      ) : null}
    </>
  );
});
