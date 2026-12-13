import { useEffect, useState } from "react";
import { parseCompactTrigger } from "@inhuman.tools/harness-model/shared";
import {
  PercentSlider,
  Radio,
  RadioGroup,
  Setting,
  SettingsGroup,
  Switch,
  TriggerRange,
} from "@inhuman.tools/harness-ui";
import { DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { Disclosure, DisclosurePanel, FieldButton } from "@inhuman.tools/harness-ui/primitives/navigation";
import { observer } from "mobx-react-lite";

import { RemoteAccess } from "./connections-section.js";
import { asText, Field, isDaemonReady, Notice, runControl } from "./shared.js";
import { useDial } from "../../client/context.js";
import { useThemePreference, type ThemePreference } from "../theme-preference.js";

/** `90%`, `0.9` and `90` name the same share; anything the harness would ignore is null. */
function percentOf(text: string): number | null {
  const ratio = parseCompactTrigger(text);
  return ratio == null ? null : Math.round(ratio * 100);
}

const SHELL_WINDOW_PRESETS: readonly { readonly id: string; readonly bytes: number; readonly label: string }[] = [
  { id: "0", bytes: 0, label: "Off — exit code only (0 KB)" },
  { id: "4096", bytes: 4096, label: "4 KB" },
  { id: "8192", bytes: 8192, label: "8 KB" },
  { id: "16384", bytes: 16384, label: "16 KB" },
  { id: "32768", bytes: 32768, label: "32 KB" },
  { id: "65536", bytes: 65536, label: "64 KB (maximum)" },
];

type RuntimeDraft = {
  compact: string;
  hard: string;
  soft: string;
  keep: string;
  glow: string;
  classifier: string;
  throttle: string;
  speculative: string;
  tail: string;
  statusline: string;
  refresh: string;
  superKey: "ctrl" | "cmd";
  hideFloor: boolean;
  textOnly: boolean;
  retryForeground: string;
  retryBackground: string;
};

function runtimeDraft(root: unknown): RuntimeDraft {
  const record = root as
    | {
        compactStrategy?: string;
        compactTriggers?: { hard?: string; soft?: string };
        compactKeepTurns?: number;
        contextGlowRemaining?: string;
        autoModeClassifier?: string;
        approvalAskThrottleMs?: number;
        speculativePolicyProcessingTools?: number;
        shellTailBytes?: number;
        statusline?: string;
        statuslineRefresh?: string;
        superKey?: string;
        hideFloorTools?: boolean;
        reActLoopIntentDetectedTrigger?: { enabled?: boolean };
        retryMaxAttempts?: number;
        retryBackgroundMaxAttempts?: number;
      }
    | undefined;
  return {
    compact: asText(record?.compactStrategy),
    hard: asText(record?.compactTriggers?.hard),
    soft: asText(record?.compactTriggers?.soft),
    keep: String(record?.compactKeepTurns ?? 1),
    glow: asText(record?.contextGlowRemaining),
    classifier: asText(record?.autoModeClassifier),
    throttle: String(record?.approvalAskThrottleMs ?? 0),
    speculative: String(record?.speculativePolicyProcessingTools ?? 0),
    tail: String(record?.shellTailBytes ?? 16384),
    statusline: asText(record?.statusline),
    refresh: asText(record?.statuslineRefresh),
    superKey: record?.superKey === "cmd" ? "cmd" : "ctrl",
    hideFloor: record?.hideFloorTools === true,
    textOnly: record?.reActLoopIntentDetectedTrigger?.enabled !== false,
    retryForeground: String(record?.retryMaxAttempts ?? 15),
    retryBackground: String(record?.retryBackgroundMaxAttempts ?? 0),
  };
}

function statuslineModeOf(raw: string): "dir" | "git" | "custom" {
  const trimmed = raw.trim();
  if (trimmed === "") return "dir";
  if (trimmed === "git") return "git";
  return "custom";
}

function refreshModeOf(raw: string): "round" | "turn" | "10s" | "30s" | "custom" {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "round") return "round";
  if (trimmed === "turn") return "turn";
  if (trimmed === "10s") return "10s";
  if (trimmed === "30s") return "30s";
  return "custom";
}

/** Live-apply kernel runtime, interface theme, TUI preferences, and remote relay configuration view. */
export const Runtime = observer(function RuntimeView() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const isLocal = dial.contour === "local";
  const root = dial.kernel?.root;
  const [scheme, setScheme] = useThemePreference();
  const [notice, setNotice] = useState("");
  const [draft, setDraft] = useState(() => runtimeDraft(root));
  const [customStatusMode, setCustomStatusMode] = useState(false);
  const [customRefreshMode, setCustomRefreshMode] = useState(false);

  useEffect(() => {
    const next = runtimeDraft(root);
    setDraft(next);
    setCustomStatusMode(statuslineModeOf(next.statusline) === "custom");
    setCustomRefreshMode(refreshModeOf(next.refresh) === "custom");
  }, [
    root,
    root?.compactStrategy,
    root?.compactTriggers?.hard,
    root?.compactTriggers?.soft,
    root?.compactKeepTurns,
    root?.contextGlowRemaining,
    root?.autoModeClassifier,
    root?.approvalAskThrottleMs,
    root?.speculativePolicyProcessingTools,
    root?.shellTailBytes,
    root?.statusline,
    root?.statuslineRefresh,
    root?.superKey,
    root?.hideFloorTools,
    root?.reActLoopIntentDetectedTrigger?.enabled,
    root?.retryMaxAttempts,
    root?.retryBackgroundMaxAttempts,
  ]);

  const patch = (payload: Parameters<typeof dial.control.kernel.patchConfig>[0]) => {
    setNotice("");
    void runControl(ready, () => dial.control.kernel.patchConfig(payload)).then((error) => {
      if (error !== "") setNotice(error);
      return undefined;
    });
  };

  const soft = percentOf(draft.soft);
  const hard = percentOf(draft.hard);
  const glow = percentOf(draft.glow);
  const effectiveSoft = soft ?? 80;
  const effectiveHard = hard ?? 90;
  const effectiveGlow = glow ?? 75;
  const glowStartsAtUsed = Math.max(0, Math.round(effectiveSoft * (1 - effectiveGlow / 100)));
  const off = [soft == null ? "Soft" : "", hard == null ? "Hard" : ""].filter((name) => name !== "");

  const shellPresets = SHELL_WINDOW_PRESETS.some((item) => item.id === draft.tail)
    ? SHELL_WINDOW_PRESETS.map((item) => ({ id: item.id, label: item.label }))
    : [
        ...SHELL_WINDOW_PRESETS.map((item) => ({ id: item.id, label: item.label })),
        { id: draft.tail, label: `Custom (${draft.tail} bytes)` },
      ];

  const activeStatusMode = customStatusMode ? "custom" : statuslineModeOf(draft.statusline);
  const activeRefreshMode = customRefreshMode ? "custom" : refreshModeOf(draft.refresh);

  return (
    <>
      <Notice message={notice} />
      <div className="flex flex-col gap-4">
        <SettingsGroup title="Appearance" intro="Color scheme for this browser workspace.">
          <RadioGroup label="Theme" value={scheme} onChange={(value) => setScheme(value as ThemePreference)}>
            <Radio value="system">System</Radio>
            <Radio value="light">Light</Radio>
            <Radio value="dark">Dark</Radio>
          </RadioGroup>
        </SettingsGroup>

        <SettingsGroup
          title="Compaction"
          intro="Long conversations are summarized automatically so they keep fitting the model's context window."
        >
          <TriggerRange
            soft={effectiveSoft}
            hard={effectiveHard}
            note={
              off.length === 0
                ? undefined
                : `${off.join(" and ")} trigger ${off.length === 1 ? "is" : "are"} off in config.json. Moving a handle turns ${off.length === 1 ? "it" : "them"} on.`
            }
            hint={
              <>
                <span className="block">Both handles measure the share of the model's context window in use.</span>
                <span className="block mt-1">
                  <b>Soft</b> warns on the context rail without interrupting the turn.
                </span>
                <span className="block mt-1">
                  <b>Hard</b> triggers automatic compaction. Hard never sits below Soft.
                </span>
              </>
            }
            onChange={(nextSoft, nextHard) => {
              setDraft({ ...draft, soft: `${nextSoft}%`, hard: `${nextHard}%` });
            }}
            onCommit={(nextSoft, nextHard) => {
              const s = `${nextSoft}%`;
              const h = `${nextHard}%`;
              setDraft((prev) => ({ ...prev, soft: s, hard: h }));
              patch({ compactTriggers: { soft: s, hard: h } });
            }}
          />
          <Setting
            label="Turns to keep"
            hint="How many of the most recent turns remain verbatim when older history is compacted. Must be a whole number of 1 or more."
          >
            <Field
              numeric
              label="Turns to keep"
              disabled={!ready}
              value={draft.keep}
              onChange={(keep) => setDraft({ ...draft, keep })}
              onCommit={() => {
                const keep = Number(draft.keep);
                if (draft.keep.trim() === "" || !Number.isSafeInteger(keep) || keep < 1) {
                  setNotice("Turns to keep requires a whole number of 1 or more.");
                  return;
                }
                patch({ compactKeepTurns: keep });
              }}
            />
          </Setting>
          <Setting
            label="Compact strategy"
            hint="Optional path to a custom compaction program (.scm). Leave empty to use the built-in strategy that updates with the harness."
          >
            <Field
              label="Compact strategy"
              placeholder="Built-in default"
              disabled={!ready}
              value={draft.compact}
              onChange={(compact) => setDraft({ ...draft, compact })}
              onCommit={() => patch({ compact: draft.compact.trim() })}
            />
          </Setting>
        </SettingsGroup>

        <SettingsGroup
          title="Auto mode judge & approvals"
          intro="How tool calls requiring a decision are evaluated by the Auto mode judge or presented for confirmation."
        >
          <Setting
            label="Auto mode judge program"
            hint="Optional path to a custom Scheme judge program for auto mode. Leave empty to use the built-in judge backed by your Decision model."
          >
            <Field
              label="Auto mode judge program"
              placeholder="Built-in default"
              disabled={!ready}
              value={draft.classifier}
              onChange={(classifier) => setDraft({ ...draft, classifier })}
              onCommit={() => patch({ autoModeClassifier: draft.classifier.trim() })}
            />
          </Setting>
          <div className="flex flex-col gap-1.5">
            <Setting
              label="Approval pause (ms)"
              hint="Blocks confirmation hotkeys briefly when an approval prompt appears mid-typing so stray keystrokes never approve a call. 0 disables the pause."
            >
              <Field
                numeric
                label="Approval pause (ms)"
                disabled={!ready}
                value={draft.throttle}
                onChange={(throttle) => setDraft({ ...draft, throttle })}
                onCommit={() => {
                  const throttle = Number(draft.throttle);
                  if (draft.throttle.trim() === "" || !Number.isFinite(throttle) || throttle < 0) {
                    setNotice("Approval pause requires a number of 0 or more milliseconds.");
                    return;
                  }
                  patch({ approvalAskThrottleMs: throttle });
                }}
              />
            </Setting>
            <div className="settings-actions">
              {(
                [
                  ["0", "Off (0 ms)"],
                  ["500", "500 ms"],
                  ["1000", "1000 ms"],
                ] as const
              ).map(([ms, label]) => (
                <Button
                  key={ms}
                  variant={draft.throttle === ms ? "secondary" : "ghost"}
                  className="permission-chip"
                  disabled={!ready}
                  onClick={() => {
                    setDraft({ ...draft, throttle: ms });
                    patch({ approvalAskThrottleMs: Number(ms) });
                  }}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
          <Setting
            label="Speculative judge lookahead"
            hint="How many queued tool calls the Auto mode judge can evaluate in parallel ahead of execution. Higher values reduce latency at extra Decision model cost. 0 disables lookahead."
          >
            <Field
              numeric
              label="Speculative judge lookahead"
              disabled={!ready}
              value={draft.speculative}
              onChange={(speculative) => setDraft({ ...draft, speculative })}
              onCommit={() => {
                const speculative = Number(draft.speculative);
                if (draft.speculative.trim() === "" || !Number.isSafeInteger(speculative) || speculative < 0) {
                  setNotice("Speculative judge lookahead requires a whole number of 0 or more.");
                  return;
                }
                patch({ speculativePolicyProcessingTools: speculative });
              }}
            />
          </Setting>
        </SettingsGroup>

        <SettingsGroup
          title="Agent loop & shell output"
          intro="Limits on live command output, automatic retries, and multi-round continuation."
        >
          <Setting
            label="Shell output window"
            hint="How much of the tail of each shell command is streamed live and passed to the model. Full logs always spill to disk."
          >
            <DropdownSelect
              label="Shell output window"
              className="col-span-full"
              value={draft.tail}
              isDisabled={!ready}
              options={shellPresets}
              onChange={(value) => {
                const next = value == null ? "16384" : String(value);
                setDraft({ ...draft, tail: next });
                patch({ shellTailBytes: Number(next) });
              }}
            />
          </Setting>
          <Setting
            label="Foreground retry limit"
            hint="Stop retrying failed model requests after this many attempts while the session is open. 0 means no limit (default: 15)."
          >
            <Field
              numeric
              label="Foreground retry limit"
              disabled={!ready}
              value={draft.retryForeground}
              onChange={(retryForeground) => setDraft({ ...draft, retryForeground })}
              onCommit={() => {
                const val = Number(draft.retryForeground);
                if (draft.retryForeground.trim() === "" || !Number.isSafeInteger(val) || val < 0) {
                  setNotice("Retry limits require whole numbers of 0 or more (0 = no limit).");
                  return;
                }
                patch({ retryMaxAttempts: val });
              }}
            />
          </Setting>
          <Setting
            label="Background retry limit"
            hint="Maximum failed model request attempts when no client has the session open. 0 means no limit."
          >
            <Field
              numeric
              label="Background retry limit"
              disabled={!ready}
              value={draft.retryBackground}
              onChange={(retryBackground) => setDraft({ ...draft, retryBackground })}
              onCommit={() => {
                const val = Number(draft.retryBackground);
                if (draft.retryBackground.trim() === "" || !Number.isSafeInteger(val) || val < 0) {
                  setNotice("Retry limits require whole numbers of 0 or more (0 = no limit).");
                  return;
                }
                patch({ retryBackgroundMaxAttempts: val });
              }}
            />
          </Setting>
          <Setting
            inline
            label="Text-only continuation"
            hint="When a round finishes with prose and no tool call, the Auto mode judge checks whether the model announced further steps and continues the turn automatically."
          >
            <Switch
              isSelected={draft.textOnly}
              isDisabled={!ready}
              onChange={(textOnly) => {
                setDraft({ ...draft, textOnly });
                patch({ textOnlyContinue: textOnly });
              }}
            >
              <span className="text-sm">Continue automatically when the model announces more work</span>
            </Switch>
          </Setting>
        </SettingsGroup>

        <SettingsGroup title="Terminal UI" intro="Controls exclusive to the terminal client (TUI).">
          <Disclosure>
            <FieldButton slot="trigger">Terminal (TUI) settings</FieldButton>
            <DisclosurePanel>
              <div className="flex flex-col gap-3 pt-2">
                <PercentSlider
                  label="Context warning glow"
                  min={5}
                  value={effectiveGlow}
                  caption={`Starts warming the TUI composer rail around ${glowStartsAtUsed}% context used (${effectiveGlow}% of runway remaining before the ${effectiveSoft}% Soft trigger).`}
                  hint="Higher percentages start warming the rail earlier; lower percentages stay neutral until compaction is close."
                  onChange={(next) => {
                    setDraft({ ...draft, glow: `${next}%` });
                  }}
                  onCommit={(next) => {
                    const g = `${next}%`;
                    setDraft((prev) => ({ ...prev, glow: g }));
                    patch({ contextGlowRemaining: g });
                  }}
                />
                <DropdownSelect
                  label="Status line"
                  className="col-span-full"
                  value={activeStatusMode}
                  isDisabled={!ready || !isLocal}
                  options={[
                    { id: "dir", label: "Working directory only" },
                    { id: "git", label: "Git branch and working tree status" },
                    { id: "custom", label: "Custom shell command…" },
                  ]}
                  onChange={(value) => {
                    const mode = String(value ?? "dir");
                    if (mode === "custom") {
                      setCustomStatusMode(true);
                    } else {
                      setCustomStatusMode(false);
                      const statusline = mode === "git" ? "git" : "";
                      setDraft({ ...draft, statusline });
                      if (isLocal) patch({ statusline });
                    }
                  }}
                />
                {activeStatusMode === "custom" ? (
                  <Field
                    label="Custom status command"
                    placeholder="git status -sb"
                    disabled={!ready || !isLocal}
                    value={draft.statusline}
                    onChange={(statusline) => setDraft({ ...draft, statusline })}
                    onCommit={() => {
                      if (isLocal) patch({ statusline: draft.statusline.trim() });
                    }}
                  />
                ) : null}
                <DropdownSelect
                  label="Status refresh"
                  className="col-span-full"
                  value={activeRefreshMode}
                  isDisabled={!ready || !isLocal}
                  options={[
                    { id: "round", label: "After each model round" },
                    { id: "turn", label: "After each turn" },
                    { id: "10s", label: "Every 10 seconds" },
                    { id: "30s", label: "Every 30 seconds" },
                    { id: "custom", label: "Custom interval…" },
                  ]}
                  onChange={(value) => {
                    const mode = String(value ?? "round");
                    if (mode === "custom") {
                      setCustomRefreshMode(true);
                    } else {
                      setCustomRefreshMode(false);
                      setDraft({ ...draft, refresh: mode });
                      if (isLocal) patch({ statuslineRefresh: mode });
                    }
                  }}
                />
                {activeRefreshMode === "custom" ? (
                  <Field
                    label="Custom refresh interval"
                    placeholder="15s"
                    disabled={!ready || !isLocal}
                    value={draft.refresh}
                    onChange={(refresh) => setDraft({ ...draft, refresh })}
                    onCommit={() => {
                      if (isLocal) patch({ statuslineRefresh: draft.refresh.trim() });
                    }}
                  />
                ) : null}
                {!isLocal ? (
                  <p className="text-xs text-muted">
                    Status line shell commands are only configurable on a local daemon.
                  </p>
                ) : null}
                <Setting
                  label="Super key"
                  hint="Primary modifier for TUI shortcuts. Ctrl is default because most terminal emulators intercept Command."
                >
                  <DropdownSelect
                    label="Super key"
                    value={draft.superKey}
                    isDisabled={!ready}
                    onChange={(value) => {
                      const superKey = value === "cmd" ? "cmd" : "ctrl";
                      setDraft({ ...draft, superKey });
                      patch({ superKey });
                    }}
                    options={[
                      { id: "ctrl", label: "Ctrl" },
                      { id: "cmd", label: "Command (⌘)" },
                    ]}
                  />
                </Setting>
                <Setting
                  inline
                  label="Hide routine read and search calls in compact view"
                  hint="Leaves read-only safety-floor calls off the TUI compact tape while keeping them visible in expanded view."
                >
                  <Switch
                    isSelected={draft.hideFloor}
                    isDisabled={!ready}
                    onChange={(hideFloor) => {
                      setDraft({ ...draft, hideFloor });
                      patch({ hideFloorTools: hideFloor });
                    }}
                  >
                    <span className="text-sm">Hide routine read and search calls in compact view</span>
                  </Switch>
                </Setting>
              </div>
            </DisclosurePanel>
          </Disclosure>
        </SettingsGroup>

        <RemoteAccess />
      </div>
    </>
  );
});
