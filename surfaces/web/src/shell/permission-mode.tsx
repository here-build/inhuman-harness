import { useState } from "react";
import {
  allowedModes,
  CLASS_GROUPS,
  CLASS_LABELS,
  classModeOf,
  classOverrideIn,
  layerConfig,
  resolveCall,
  type ClassId,
  type ClassMode,
} from "@inhuman.tools/harness-model/session";
import { autoModeProblem } from "@inhuman.tools/harness-transcript/names";
import {
  PermissionModeControl,
  type PermissionClassGroupView,
  type PermissionModeValue,
  type PermissionOverrideScope,
} from "@inhuman.tools/harness-ui";
import { observer } from "mobx-react-lite";

import { clusterOf, layersFrom } from "./permissions-view.js";
import { resolveProjectId } from "./project-skills.js";
import { useDial } from "../client/context.js";

type Mode = PermissionModeValue;
export type OverrideScope = PermissionOverrideScope;

function isClassId(id: string): id is ClassId {
  return Object.hasOwn(CLASS_LABELS, id);
}

/** A mode plus class rules applied together. Rules go to the scope the panel is set to. */
const PRESETS: readonly {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly mode: Mode;
  readonly classes: Readonly<Partial<Record<ClassId, ClassMode>>>;
}[] = [
  {
    id: "auto-edit",
    label: "Auto, edit files freely",
    hint: "workspace writes always",
    mode: "auto",
    classes: { "workspace-write": "always" },
  },
  {
    id: "auto-offline",
    label: "Auto, offline",
    hint: "network, installs, remote ask",
    mode: "auto",
    classes: { "network-egress": "manual", "package-install": "manual", "remote-write": "manual", publish: "manual" },
  },
];

/**
 * The permission mode is one coloured word; pressing it opens modes, presets and per-class rules.
 * Absent mode reads as auto. A staged pick stays local: it is not the kernel default.
 */
export const PermissionMode = observer(function PermissionModeView({
  staged = null,
  seed = null,
  onStage = null,
}: {
  readonly staged?: Mode | null;
  readonly seed?: Mode | null;
  readonly onStage?: ((mode: Mode) => void) | null;
}) {
  const dial = useDial();
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<OverrideScope>("session");

  const mode = onStage == null ? modeOf(dial) : (staged ?? seed ?? "manual");
  const problem =
    mode === "auto" ? autoModeProblem(onStage == null ? dial.session?.root : undefined, dial.kernel?.root) : null;
  const sessionId = dial.attachedSessionId;
  const sessionPath = dial.session?.root.path ?? "";
  const canWrite =
    onStage == null && dial.link == null && (dial.session != null ? sessionId != null : dial.kernel != null);
  const showAdjust = onStage == null && dial.session != null && sessionId != null;

  const projectOverlay =
    (sessionPath !== ""
      ? ((dial.project?.root.path === sessionPath
          ? dial.project.root.authorizationJson
          : dial.projects.get(sessionPath)?.root.authorizationJson) ??
        dial.projectRows?.list.find((row) => row.workspacePath === sessionPath || row.projectId === sessionPath)
          ?.authorizationJson)
      : undefined) ?? "";

  const setMode = (policy: Mode): void => {
    if (onStage != null) {
      onStage(policy);
      return;
    }
    if (dial.link != null) return;
    // A session stores the choice and the last-used default. No session: the kernel default alone.
    if (dial.session != null) {
      if (sessionId == null) return;
      void dial.runtime.policy.setMode({ sessionId, mode: policy }).catch(() => undefined);
      return;
    }
    if (dial.kernel != null) {
      void dial.control.kernel.patchConfig({ defaultPermissionMode: policy }).catch(() => undefined);
    }
  };

  const setClass = (id: ClassId, next: ClassMode | null): void => {
    if (sessionId == null || dial.link != null) return;
    if (scope === "project") {
      const projectId = resolveProjectId(dial, sessionPath) ?? sessionPath;
      if (projectId === "") return;
      void dial.control.projects.setClassMode({ projectId, classId: id, mode: next }).catch(() => undefined);
      return;
    }
    void dial.runtime.policy.setClassMode({ sessionId, classId: id, mode: next }).catch(() => undefined);
  };

  const rows = showAdjust ? overridesOf(dial.session?.root, mode, projectOverlay) : [];
  const customCount = rows.filter((row) => row.session !== null || row.project !== null).length;
  const presets = showAdjust
    ? PRESETS.map((preset) => ({
        id: preset.id,
        label: preset.label,
        hint: preset.hint,
        active:
          mode === preset.mode &&
          Object.entries(preset.classes).every(([id, want]) => rows.find((row) => row.id === id)?.effective === want),
      }))
    : [];
  const applyPreset = (presetId: string): void => {
    const preset = PRESETS.find((candidate) => candidate.id === presetId);
    if (preset == null) return;
    setMode(preset.mode);
    for (const [id, next] of Object.entries(preset.classes)) {
      if (isClassId(id)) setClass(id, next);
    }
    setOpen(false);
  };
  const groups: PermissionClassGroupView[] = showAdjust
    ? CLASS_GROUPS.map((group) => ({
        title: group.title,
        classes: group.classes.map((id) => {
          const row = rows.find((candidate) => candidate.id === id)!;
          const here = scope === "session" ? row.session : row.project;
          return {
            id,
            label: CLASS_LABELS[id],
            source: row.source,
            effective: row.effective,
            overridden: here !== null,
            allowedModes: allowedModes(id),
          };
        }),
      }))
    : [];

  return (
    <PermissionModeControl
      mode={mode}
      disabled={onStage == null && !canWrite}
      problem={problem}
      showAdjust={showAdjust}
      adjustOpen={open}
      customCount={customCount}
      scope={scope}
      groups={groups}
      presets={presets}
      onPresetSelect={applyPreset}
      onModeChange={setMode}
      onAdjustOpenChange={setOpen}
      onScopeChange={setScope}
      onClassModeChange={(classId, next) => {
        if (isClassId(classId)) setClass(classId, next);
      }}
      onClassReset={(classId) => {
        if (isClassId(classId)) setClass(classId, null);
      }}
    />
  );
});

type OverrideRow = {
  readonly id: ClassId;
  readonly effective: ClassMode;
  readonly session: ClassMode | null;
  readonly project: ClassMode | null;
  /** Where a non-default value comes from: `session`, `project`, `config`, or "" for the mode default. */
  readonly source: string;
};

type AuthRoot = {
  readonly authorizationUserJson: string;
  readonly authorizationProjectJson: string;
  readonly authorizationOverlayJson: string;
};

/** What each class does for an ask in `mode`, and which scope overrides it. */
export function overridesOf(root: AuthRoot | undefined, mode: Mode, projectOverlay: string): OverrideRow[] {
  const texts = {
    user: root?.authorizationUserJson ?? "",
    project: root?.authorizationProjectJson ?? "",
    session: root?.authorizationOverlayJson ?? "",
  };
  const layers = layersFrom(texts);
  const session = layerConfig(texts.session);
  const project = layerConfig(projectOverlay);
  return CLASS_GROUPS.flatMap((group) =>
    group.classes.map((id) => {
      const found = resolveCall(layers, {
        mode,
        cluster: clusterOf(id),
        tier: "ask",
        classes: [id],
        unattended: false,
      });
      const p = classOverrideIn(project, id);
      const source =
        found.layer === "session" ? "session" : found.layer === "user" ? (p !== null ? "project" : "config") : "";
      return { id, effective: classModeOf(found.resolver), session: classOverrideIn(session, id), project: p, source };
    }),
  );
}

function modeOf(dial: ReturnType<typeof useDial>): Mode {
  const session = dial.session?.root;
  const value = session?.permissionMode ?? session?.standingPermissionMode ?? dial.kernel?.root.defaultPermissionMode;
  return value === "manual" || value === "auto" || value === "yolo" ? value : "auto";
}
