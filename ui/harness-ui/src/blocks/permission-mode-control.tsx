import { useRef } from "react";
import { Button, Radio, RadioGroup } from "react-aria-components";

import { NativePopover, ToggleButton, ToggleButtonGroup } from "../primitives/index.js";
import { useVoice } from "../voice/index.js";

export type PermissionModeValue = "manual" | "auto" | "yolo";
export type PermissionOverrideScope = "session" | "project";
export type PermissionClassModeValue = "manual" | "auto" | "always";

/** One policy class override row rendered inside the permissions popover. */
export interface PermissionClassOverrideItem {
  readonly id: string;
  readonly label: string;
  readonly source: string;
  readonly effective: PermissionClassModeValue;
  readonly overridden: boolean;
  readonly allowedModes: readonly PermissionClassModeValue[];
}

/** Grouped list of class overrides rendered inside the permissions popover. */
export interface PermissionClassGroupView {
  readonly title: string;
  readonly classes: readonly PermissionClassOverrideItem[];
}

/** A named mode plus class rules, applied in one press. */
export interface PermissionPresetView {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly active: boolean;
}

const MODES: readonly (readonly [PermissionModeValue, string])[] = [
  ["manual", "ask before every action"],
  ["auto", "auto mode judge approves safe calls"],
  ["yolo", "approve everything"],
];

const CLASS_WORDS: Readonly<Record<PermissionClassModeValue, string>> = {
  manual: "ask",
  auto: "auto",
  always: "always",
};

export interface PermissionModeControlProps {
  readonly mode: PermissionModeValue;
  readonly disabled?: boolean;
  /** Why the current mode cannot act (auto without a judge). Colours the word; the now slot explains it. */
  readonly problem?: string | null;
  /** Show presets and per-class rules (a live session); otherwise the popover holds the modes alone. */
  readonly showAdjust?: boolean;
  readonly adjustOpen?: boolean;
  readonly customCount?: number;
  readonly scope?: PermissionOverrideScope;
  readonly groups?: readonly PermissionClassGroupView[];
  readonly presets?: readonly PermissionPresetView[];
  readonly onModeChange: (mode: PermissionModeValue) => void;
  readonly onAdjustOpenChange?: (open: boolean) => void;
  readonly onScopeChange?: (scope: PermissionOverrideScope) => void;
  readonly onClassModeChange?: (classId: string, next: PermissionClassModeValue) => void;
  readonly onClassReset?: (classId: string) => void;
  readonly onPresetSelect?: (presetId: string) => void;
}

/**
 * The permission mode as one word in its colour — manual grey, auto blue, yolo
 * amber — with the count of custom rules beside it. Pressing it opens the whole
 * control: the three modes, presets, and per-class rules.
 */
export function PermissionModeControl({
  mode,
  disabled = false,
  problem = null,
  showAdjust = false,
  adjustOpen = false,
  customCount = 0,
  scope = "session",
  groups = [],
  presets = [],
  onModeChange,
  onAdjustOpenChange,
  onScopeChange,
  onClassModeChange,
  onClassReset,
  onPresetSelect,
}: PermissionModeControlProps) {
  const voice = useVoice();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const rules = customCount === 0 ? "" : ` · ${customCount} ${customCount === 1 ? "rule" : "rules"}`;
  const setOpen = (open: boolean): void => onAdjustOpenChange?.(open);

  return (
    <div className="permission-mode">
      <Button
        ref={triggerRef}
        className="permission-trigger touch-target"
        data-mode={mode}
        data-problem={problem == null ? undefined : ""}
        isDisabled={disabled || onAdjustOpenChange == null}
        aria-haspopup="dialog"
        aria-expanded={adjustOpen}
        aria-label={`${voice.composer.permissionModeLabel}: ${mode}${rules}${problem == null ? "" : `. ${problem}`}`}
        onPress={() => setOpen(!adjustOpen)}
      >
        <span className="permission-trigger-word">{mode}</span>
        {rules === "" ? null : <span className="permission-trigger-rules">{rules}</span>}
      </Button>
      <NativePopover
        className="permission-panel"
        triggerRef={triggerRef}
        isOpen={adjustOpen}
        onOpenChange={setOpen}
        placement="top-start"
      >
        <div role="dialog" aria-label={voice.composer.permissionModeLabel} className="permission-panel-body">
          <RadioGroup
            aria-label={voice.composer.permissionModeLabel}
            className="permission-modes"
            value={mode}
            isDisabled={disabled}
            onChange={(value) => {
              if (value === "manual" || value === "auto" || value === "yolo") onModeChange(value);
            }}
          >
            {MODES.map(([id, hint]) => (
              <Radio key={id} value={id} className="permission-mode-option" data-mode={id}>
                <span className="permission-mode-word">{id}</span>
                <span className="permission-mode-hint">{hint}</span>
              </Radio>
            ))}
          </RadioGroup>
          {!showAdjust || presets.length === 0 || onPresetSelect == null ? null : (
            <section aria-label="Presets" className="permission-section">
              <h4 className="permission-group">Presets</h4>
              {presets.map((preset) => (
                <Button
                  key={preset.id}
                  className="permission-preset"
                  data-active={preset.active || undefined}
                  isDisabled={disabled}
                  onPress={() => onPresetSelect(preset.id)}
                >
                  <span>{preset.label}</span>
                  <span className="permission-mode-hint">{preset.hint}</span>
                </Button>
              ))}
            </section>
          )}
          {!showAdjust ? null : (
            <section aria-label="Per-class rules" className="permission-section">
              <div className="permission-scope">
                <span className="permission-scope-label">Rules apply to</span>
                <ToggleButtonGroup
                  aria-label="Scope"
                  selectionMode="single"
                  disallowEmptySelection
                  selectedKeys={new Set<PermissionOverrideScope>([scope])}
                  onSelectionChange={(keys) => {
                    const [key] = [...keys];
                    if ((key === "session" || key === "project") && onScopeChange != null) onScopeChange(key);
                  }}
                >
                  <ToggleButton id="session" className="permission-chip">
                    this session
                  </ToggleButton>
                  <ToggleButton id="project" className="permission-chip">
                    this project
                  </ToggleButton>
                </ToggleButtonGroup>
              </div>
              {groups.map((group) => (
                <section key={group.title} aria-label={group.title}>
                  <h4 className="permission-group">{group.title}</h4>
                  {group.classes.map((item) => (
                    <div key={item.id} className="permission-class" data-overridden={item.overridden || undefined}>
                      <span className="permission-class-label" title={item.id}>
                        {item.label}
                        {item.source === "" ? null : <span className="permission-class-source"> · {item.source}</span>}
                      </span>
                      <ToggleButtonGroup
                        aria-label={item.label}
                        selectionMode="single"
                        selectedKeys={new Set<PermissionClassModeValue>([item.effective])}
                        onSelectionChange={(keys) => {
                          const [key] = [...keys];
                          if ((key === "manual" || key === "auto" || key === "always") && onClassModeChange != null) {
                            onClassModeChange(item.id, key);
                          }
                        }}
                      >
                        {item.allowedModes.map((classWord) => (
                          <ToggleButton key={classWord} id={classWord} className="permission-chip">
                            {CLASS_WORDS[classWord]}
                          </ToggleButton>
                        ))}
                      </ToggleButtonGroup>
                      {!item.overridden || onClassReset == null ? null : (
                        <Button
                          className="permission-reset"
                          aria-label={`Reset ${item.label} for this ${scope}`}
                          onPress={() => onClassReset(item.id)}
                        >
                          ×
                        </Button>
                      )}
                    </div>
                  ))}
                </section>
              ))}
            </section>
          )}
        </div>
      </NativePopover>
    </div>
  );
}
