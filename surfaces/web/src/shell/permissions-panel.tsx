import { useEffect, useId, useState } from "react";
import {
  allowedModes,
  CLASS_GROUPS,
  CLASS_LABELS,
  classModeOf,
  classOverrideIn,
  layerConfig,
  overlayUserLayer,
  resolveCall,
  withClassMode,
  type AuthMode,
  type ClassId,
  type ClassMode,
} from "@inhuman.tools/harness-model/session";
import { autoModeProblem } from "@inhuman.tools/harness-transcript/names";
import {
  LayerBadge,
  PermissionsExplainBlock,
  PermissionsMatrixBlock,
  Radio,
  RadioGroup,
  StoredPermissionList,
} from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { ToggleButton, ToggleButtonGroup } from "@inhuman.tools/harness-ui/primitives/form-controls";
import { Disclosure, DisclosurePanel, FieldButton } from "@inhuman.tools/harness-ui/primitives/navigation";
import { observer } from "mobx-react-lite";

import {
  clusterOf,
  explain,
  layersFrom,
  permissionsFromState,
  permissionsView,
  revokeGrantRow,
  type ExplainLines,
} from "./permissions-view.js";
import { resolveProjectId } from "./project-skills.js";
import { Group, Notice, runControl } from "./settings/shared.js";
import { useDial } from "../client/context.js";

type EditScope = "global" | "project";

const CLASS_WORDS: Readonly<Record<ClassMode, string>> = {
  manual: "ask",
  auto: "auto",
  always: "always",
};

const MODE_OPTIONS: readonly { readonly id: AuthMode; readonly label: string; readonly hint: string }[] = [
  { id: "manual", label: "manual", hint: "Ask before every sensitive action" },
  { id: "auto", label: "auto", hint: "Auto mode judge approves safe calls" },
  { id: "yolo", label: "yolo", hint: "Approve everything automatically" },
];

const PRESETS: readonly {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly mode: AuthMode;
  readonly classes: Readonly<Partial<Record<ClassId, ClassMode>>>;
}[] = [
  {
    id: "auto-edit",
    label: "Auto, edit files freely",
    hint: "Workspace writes always allowed",
    mode: "auto",
    classes: { "workspace-write": "always" },
  },
  {
    id: "auto-offline",
    label: "Auto, offline",
    hint: "Network, installs, and remote writes ask first",
    mode: "auto",
    classes: { "network-egress": "manual", "package-install": "manual", "remote-write": "manual", publish: "manual" },
  },
];

function validMode(value: unknown): AuthMode {
  return value === "manual" || value === "auto" || value === "yolo" ? value : "auto";
}

/** Master permissions control room: Global & Project policies, explicit current-session overrides, grants, and Explain. */
export const PermissionsPanel = observer(function PermissionsPanelView() {
  const dial = useDial();
  const kernel = dial.kernel;
  const root = dial.session?.root;
  const sessionId = dial.attachedSessionId;
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState("");
  const [showSessionPerClass, setShowSessionPerClass] = useState(false);
  const probeId = useId();
  const probeHelpId = useId();
  const noticeId = useId();
  const [lines, setLines] = useState<ExplainLines | null>(null);

  const activeProjectPath = root?.path ?? dial.project?.root.path ?? "";
  const [scope, setScope] = useState<EditScope>(activeProjectPath !== "" ? "project" : "global");
  useEffect(() => {
    if (activeProjectPath === "" && scope === "project") setScope("global");
  }, [activeProjectPath, scope]);

  if (kernel == null) return <p className="text-sm text-subtle">The daemon is not connected.</p>;

  const disabledWrites = dial.link != null;
  const ready = !disabledWrites;
  const effectiveScope: EditScope = activeProjectPath !== "" && scope === "project" ? "project" : "global";

  const heldProject =
    activeProjectPath === ""
      ? null
      : dial.project?.root.path === activeProjectPath
        ? dial.project.root
        : (dial.projects.get(activeProjectPath)?.root ?? null);
  const projectRow =
    activeProjectPath === ""
      ? null
      : (dial.projectRows?.list.find(
          (row) => row.workspacePath === activeProjectPath || row.projectId === activeProjectPath,
        ) ?? null);

  const globalMode = validMode(kernel.root.defaultPermissionMode);
  const projectPinnedMode = heldProject?.defaultPermissionMode ?? "";
  const projectEffectiveMode: AuthMode =
    projectPinnedMode === "manual" || projectPinnedMode === "auto" || projectPinnedMode === "yolo"
      ? projectPinnedMode
      : globalMode;
  const scopedMode: AuthMode = effectiveScope === "project" ? projectEffectiveMode : globalMode;

  const sessionMode = validMode(root?.permissionMode ?? root?.standingPermissionMode ?? projectEffectiveMode);
  const judgeProblem =
    scopedMode === "auto" || (sessionId != null && sessionMode === "auto") ? autoModeProblem(root, kernel.root) : null;

  const userAuthText = kernel.root.authorizationJson ?? "";
  const projectOverlayText =
    heldProject?.authorizationJson ??
    (projectRow as { readonly authorizationJson?: string } | null)?.authorizationJson ??
    "";
  const repoPolicyText = root?.authorizationProjectJson ?? projectRow?.repoAuthorizationJson ?? "";
  const sessionOverlayText = root?.authorizationOverlayJson ?? "";

  const userConfig = layerConfig(userAuthText);
  const projectConfig = layerConfig(projectOverlayText);
  const sessionConfig = layerConfig(sessionOverlayText);

  const scopedUserLayer =
    effectiveScope === "project" ? overlayUserLayer(userAuthText, projectOverlayText) : userAuthText;
  const scopedLayers = layersFrom({
    user: scopedUserLayer,
    project: effectiveScope === "project" ? repoPolicyText : "",
    session: "",
  });

  const data = permissionsFromState({
    mode: sessionId != null ? sessionMode : scopedMode,
    kernelAuthorizationJson: scopedUserLayer,
    session: root,
    projectRow,
    kernelMeta: dial.kernelMeta?.list[0] ?? null,
    grantRows: dial.grants?.list ?? [],
    nowMs: Date.now(),
  });
  const view = permissionsView(data);

  const setGlobalMode = (nextMode: AuthMode) => {
    setNotice("");
    void runControl(ready, () => dial.control.kernel.patchConfig({ defaultPermissionMode: nextMode })).then(setNotice);
  };

  const setProjectMode = (nextMode: AuthMode | "") => {
    if (activeProjectPath === "") return;
    const projectId = resolveProjectId(dial, activeProjectPath) ?? activeProjectPath;
    setNotice("");
    void runControl(ready, () =>
      dial.control.projects.patch({
        projectId,
        defaultPermissionMode: nextMode === "" ? null : nextMode,
      }),
    ).then(setNotice);
  };

  const setScopedClassMode = (classId: ClassId, next: ClassMode | null) => {
    setNotice("");
    if (effectiveScope === "project" && activeProjectPath !== "") {
      const projectId = resolveProjectId(dial, activeProjectPath) ?? activeProjectPath;
      void runControl(ready, () => dial.control.projects.setClassMode({ projectId, classId, mode: next })).then(
        setNotice,
      );
      return;
    }
    const updated = withClassMode(userConfig, classId, next);
    const payload = Object.keys(updated).length === 0 ? null : (updated as Record<string, unknown>);
    void runControl(ready, () => dial.control.kernel.patchConfig({ authorization: payload })).then(setNotice);
  };

  const applyPreset = (presetId: string) => {
    const preset = PRESETS.find((item) => item.id === presetId);
    if (preset == null) return;
    setNotice("");
    if (effectiveScope === "project" && activeProjectPath !== "") {
      const projectId = resolveProjectId(dial, activeProjectPath) ?? activeProjectPath;
      void runControl(ready, async () => {
        await dial.control.projects.patch({ projectId, defaultPermissionMode: preset.mode });
        for (const [id, classMode] of Object.entries(preset.classes)) {
          await dial.control.projects.setClassMode({
            projectId,
            classId: id as ClassId,
            mode: classMode ?? null,
          });
        }
      }).then(setNotice);
      return;
    }
    let nextAuth = userConfig;
    for (const [id, classMode] of Object.entries(preset.classes)) {
      nextAuth = withClassMode(nextAuth, id as ClassId, classMode ?? null);
    }
    const payload = Object.keys(nextAuth).length === 0 ? null : (nextAuth as Record<string, unknown>);
    void runControl(ready, () =>
      dial.control.kernel.patchConfig({
        defaultPermissionMode: preset.mode,
        authorization: payload,
      }),
    ).then(setNotice);
  };

  const setSessionModeOverride = (nextMode: AuthMode) => {
    if (sessionId == null) return;
    setNotice("");
    void runControl(ready, () => dial.runtime.policy.setMode({ sessionId, mode: nextMode })).then(setNotice);
  };

  const setSessionClassOverride = (classId: ClassId, next: ClassMode | null) => {
    if (sessionId == null) return;
    setNotice("");
    void runControl(ready, () => dial.runtime.policy.setClassMode({ sessionId, classId, mode: next })).then(setNotice);
  };

  const allClassIds = CLASS_GROUPS.flatMap((group) => group.classes);
  const sessionOverriddenClasses = allClassIds.filter((id) => classOverrideIn(sessionConfig, id) !== null);

  const clearAllSessionOverrides = () => {
    if (sessionId == null || sessionOverriddenClasses.length === 0) return;
    setNotice("");
    void runControl(ready, async () => {
      for (const classId of sessionOverriddenClasses) {
        await dial.runtime.policy.setClassMode({ sessionId, classId, mode: null });
      }
    }).then(setNotice);
  };

  return (
    <>
      <Notice id={noticeId} message={notice} />
      {judgeProblem == null ? null : (
        <Notice
          message={`Auto mode judge unavailable (${judgeProblem}). Configure a Decision model in Memory & Auxiliary.`}
        />
      )}
      {view.warnings.map((warning) => (
        <p key={warning} className="permissions-warning" role="status">
          {warning}
        </p>
      ))}

      {sessionId != null && root != null ? (
        <div className="settings-session-bar" role="region" aria-label="Current session overrides">
          <div className="flex flex-col gap-0.5">
            <span className="font-strong">
              Current session: <span className="mono">{sessionMode}</span>
              {sessionOverriddenClasses.length > 0
                ? ` · ${sessionOverriddenClasses.length} session rule${sessionOverriddenClasses.length === 1 ? "" : "s"}`
                : ""}
            </span>
            <span className="text-xs text-muted">
              Temporary overrides below affect only the open conversation without changing project or global defaults.
            </span>
          </div>
          <div className="settings-actions">
            <ToggleButtonGroup
              aria-label="Override mode for current session"
              selectionMode="single"
              disallowEmptySelection
              isDisabled={!ready || busy}
              selectedKeys={new Set<AuthMode>([sessionMode])}
              onSelectionChange={(keys) => {
                const [key] = [...keys];
                if (key === "manual" || key === "auto" || key === "yolo") setSessionModeOverride(key);
              }}
            >
              <ToggleButton id="manual" className="permission-chip">
                Session: manual
              </ToggleButton>
              <ToggleButton id="auto" className="permission-chip">
                Session: auto
              </ToggleButton>
              <ToggleButton id="yolo" className="permission-chip">
                Session: yolo
              </ToggleButton>
            </ToggleButtonGroup>
            <Button
              variant="ghost"
              className="permission-chip"
              aria-pressed={showSessionPerClass}
              onClick={() => setShowSessionPerClass((prev) => !prev)}
            >
              {showSessionPerClass ? "Hide per-class session overrides" : "Override classes for current session"}
            </Button>
            {sessionOverriddenClasses.length > 0 ? (
              <Button
                variant="ghost"
                className="permission-chip"
                disabled={!ready || busy}
                onClick={clearAllSessionOverrides}
              >
                Reset session rules
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      <Group
        title="Standing permission mode"
        intro="Controls how tool calls are approved across new and standing sessions. Global defaults apply everywhere unless overridden for a project."
      >
        <div className="permission-scope">
          <span className="permission-scope-label">Configuring</span>
          <ToggleButtonGroup
            aria-label="Policy scope"
            selectionMode="single"
            disallowEmptySelection
            selectedKeys={new Set<EditScope>([effectiveScope])}
            onSelectionChange={(keys) => {
              const [key] = [...keys];
              if (key === "global" || (key === "project" && activeProjectPath !== "")) setScope(key);
            }}
          >
            <ToggleButton id="global" className="permission-chip">
              Global defaults
            </ToggleButton>
            <ToggleButton id="project" className="permission-chip" isDisabled={activeProjectPath === ""}>
              This project
            </ToggleButton>
          </ToggleButtonGroup>
        </div>

        <RadioGroup
          label={effectiveScope === "project" ? "Project permission mode" : "Global permission mode"}
          value={effectiveScope === "project" ? (projectPinnedMode === "" ? "inherit" : projectPinnedMode) : globalMode}
          isDisabled={!ready || busy}
          onChange={(value) => {
            if (effectiveScope === "project") {
              if (value === "inherit") setProjectMode("");
              else if (value === "manual" || value === "auto" || value === "yolo") setProjectMode(value);
            } else if (value === "manual" || value === "auto" || value === "yolo") {
              setGlobalMode(value);
            }
          }}
        >
          {effectiveScope === "project" ? (
            <Radio value="inherit">
              <span className="permission-mode-word">inherit ({globalMode})</span>{" "}
              <span className="permission-mode-hint">— Follow global standing mode</span>
            </Radio>
          ) : null}
          {MODE_OPTIONS.map((opt) => (
            <Radio key={opt.id} value={opt.id} data-mode={opt.id}>
              <span className="permission-mode-word">{opt.label}</span>{" "}
              <span className="permission-mode-hint">— {opt.hint}</span>
            </Radio>
          ))}
        </RadioGroup>

        <div className="flex flex-col gap-1 pt-1">
          <span className="permission-group">
            Quick presets ({effectiveScope === "project" ? "This project" : "Global"})
          </span>
          {PRESETS.map((preset) => (
            <Button
              key={preset.id}
              variant="ghost"
              className="permission-preset"
              disabled={!ready || busy}
              onClick={() => applyPreset(preset.id)}
            >
              <span>{preset.label}</span>
              <span className="permission-mode-hint">{preset.hint}</span>
            </Button>
          ))}
        </div>
      </Group>

      <Group
        title={`Per-class rules (${effectiveScope === "project" ? "This project" : "Global defaults"})`}
        intro="Fine-tune how specific action categories are handled. High-risk classes cap at auto so the Auto mode judge always reviews them."
      >
        {CLASS_GROUPS.map((group) => (
          <section key={group.title} aria-label={group.title}>
            <h4 className="permission-group">{group.title}</h4>
            {group.classes.map((id) => {
              const found = resolveCall(scopedLayers, {
                mode: scopedMode,
                cluster: clusterOf(id),
                tier: "ask",
                classes: [id],
                unattended: false,
              });
              const effective = classModeOf(found.resolver);
              const globalOverride = classOverrideIn(userConfig, id);
              const projectOverride = classOverrideIn(projectConfig, id);
              const sessionOverride = sessionId != null ? classOverrideIn(sessionConfig, id) : null;
              const overriddenHere = effectiveScope === "project" ? projectOverride !== null : globalOverride !== null;
              const sourceNote =
                effectiveScope === "project"
                  ? projectOverride !== null
                    ? "project"
                    : globalOverride !== null
                      ? "global"
                      : ""
                  : globalOverride !== null
                    ? "custom"
                    : "";
              const modes = allowedModes(id);

              return (
                <div key={id} className="flex flex-col gap-1 py-0.5">
                  <div className="permission-class" data-overridden={overriddenHere || undefined}>
                    <span className="permission-class-label" title={id}>
                      {CLASS_LABELS[id]}
                      {sourceNote === "" ? null : <span className="permission-class-source"> · {sourceNote}</span>}
                      {sessionOverride == null ? null : (
                        <span className="permission-class-source"> · session: {CLASS_WORDS[sessionOverride]}</span>
                      )}
                    </span>
                    <ToggleButtonGroup
                      aria-label={CLASS_LABELS[id]}
                      selectionMode="single"
                      disallowEmptySelection
                      isDisabled={!ready || busy}
                      selectedKeys={new Set<ClassMode>([effective])}
                      onSelectionChange={(keys) => {
                        const [key] = [...keys];
                        if (key === "manual" || key === "auto" || key === "always") {
                          setScopedClassMode(id, key);
                        }
                      }}
                    >
                      {modes.map((classWord) => (
                        <ToggleButton key={classWord} id={classWord} className="permission-chip">
                          {CLASS_WORDS[classWord]}
                        </ToggleButton>
                      ))}
                    </ToggleButtonGroup>
                    {overriddenHere ? (
                      <Button
                        variant="ghost"
                        className="permission-reset"
                        disabled={!ready || busy}
                        aria-label={`Reset ${CLASS_LABELS[id]} for ${effectiveScope}`}
                        onClick={() => setScopedClassMode(id, null)}
                      >
                        ×
                      </Button>
                    ) : null}
                  </div>

                  {sessionId != null && (showSessionPerClass || sessionOverride !== null) ? (
                    <div className="flex items-center justify-end gap-2 text-xs text-muted">
                      <span>Current session override:</span>
                      <ToggleButtonGroup
                        aria-label={`Override ${CLASS_LABELS[id]} for current session`}
                        selectionMode="single"
                        isDisabled={!ready || busy}
                        selectedKeys={
                          sessionOverride == null ? new Set<ClassMode>() : new Set<ClassMode>([sessionOverride])
                        }
                        onSelectionChange={(keys) => {
                          const [key] = [...keys];
                          if (key === "manual" || key === "auto" || key === "always") {
                            setSessionClassOverride(id, key);
                          }
                        }}
                      >
                        {modes.map((classWord) => (
                          <ToggleButton key={classWord} id={classWord} className="permission-chip">
                            {CLASS_WORDS[classWord]}
                          </ToggleButton>
                        ))}
                      </ToggleButtonGroup>
                      {sessionOverride != null ? (
                        <Button
                          variant="ghost"
                          className="permission-chip"
                          disabled={!ready || busy}
                          aria-label={`Clear session override for ${CLASS_LABELS[id]}`}
                          onClick={() => setSessionClassOverride(id, null)}
                        >
                          Clear
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </section>
        ))}
      </Group>

      <Group
        title="Grants & acknowledgements"
        intro="Standing approvals granted from prompts or policy files. Prompt grants can be revoked at any time."
      >
        <StoredPermissionList
          title="Stored grants"
          rows={view.grants}
          empty="No stored grants."
          busy={busy || disabledWrites}
          onRevoke={(row) => {
            setBusy(true);
            setNotice("");
            void revokeGrantRow(dial.control.grants, row.id)
              .then((revoked) => {
                if (!revoked) setNotice("Could not revoke grant.");
                return undefined;
              })
              .catch((error: unknown) => setNotice(error instanceof Error ? error.message : "Could not revoke grant."))
              .finally(() => setBusy(false));
          }}
        />
        {view.flags.length > 0 ? (
          <section className="permissions-section" aria-label="Flags in force">
            <h3 className="permissions-heading">Requires explicit acknowledgement</h3>
            {view.flags.map((flag) => (
              <p key={`${flag.layer}\0${flag.label}`} className="permissions-flag">
                {flag.label} <LayerBadge layer={flag.layer} />
                {flag.why === "" ? null : <span className="permissions-flag-why"> — {flag.why}</span>}
              </p>
            ))}
          </section>
        ) : null}
        <StoredPermissionList
          title="Stored acknowledgements"
          rows={view.acks}
          empty="No stored acknowledgements."
          busy={busy || disabledWrites}
          onRevoke={(row) => {
            setBusy(true);
            setNotice("");
            void revokeGrantRow(dial.control.grants, row.id)
              .then((revoked) => {
                if (!revoked) setNotice("Could not revoke acknowledgement.");
                return undefined;
              })
              .catch((error: unknown) =>
                setNotice(error instanceof Error ? error.message : "Could not revoke acknowledgement."),
              )
              .finally(() => setBusy(false));
          }}
        />
      </Group>

      <Group
        title="Policy inspector"
        intro="Test any shell command, file path, or MCP tool call against the active policy layers."
      >
        <PermissionsExplainBlock
          probeId={probeId}
          probeHelpId={probeHelpId}
          noticeId={noticeId}
          hasNotice={notice !== ""}
          canExplain={sessionId != null && !disabledWrites}
          probe={probe}
          lines={lines}
          onProbeChange={setProbe}
          onSubmit={() => {
            if (sessionId == null || disabledWrites) return;
            setNotice("");
            void explain(dial.runtime.policy, sessionId, probe, view.mode)
              .then(setLines)
              .catch((error: unknown) => setNotice(error instanceof Error ? error.message : "Could not explain."));
          }}
        />
        <Disclosure>
          <FieldButton slot="trigger">Effective Ask / Soft-deny matrix</FieldButton>
          <DisclosurePanel>
            <div className="pt-2">
              <PermissionsMatrixBlock mode={view.mode} classes={view.classes} />
            </div>
          </DisclosurePanel>
        </Disclosure>
      </Group>
    </>
  );
});

export {
  PermissionsBodyBlock as PermissionsBody,
  ExplainResultBlock as ExplainResult,
} from "@inhuman.tools/harness-ui";
