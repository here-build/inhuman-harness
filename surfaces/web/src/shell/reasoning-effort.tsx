import {
  formatReasoningEffortLabel,
  isReasoningEffort,
  reasoningEffortOf,
  reasoningProfileFor,
  willEffortSwitchDropCache,
  type ReasoningEffort,
} from "@inhuman.tools/harness-model";
import { ReasoningEffortControl } from "@inhuman.tools/harness-ui";
import { observer } from "mobx-react-lite";

import { useDial } from "../client/context.js";
import type { ModelChoice, ModelWire } from "./model-choice.js";

/**
 * The session's reasoning effort override, as a word under the model picker.
 * Hidden when the current model does not support reasoning and no override is set.
 * When a warm trajectory exists on the current model, menu items that would
 * invalidate the prompt cache display an explicit `drops cache` hint.
 */
export const ReasoningEffortPicker = observer(function ReasoningEffortPickerView({
  model,
  wires,
  staged = null,
  seed = null,
  agentEffort = null,
  disabled = false,
  onStage = null,
}: {
  readonly model: ModelChoice;
  readonly wires: readonly ModelWire[];
  readonly staged?: ReasoningEffort | "" | null;
  readonly seed?: ReasoningEffort | null;
  readonly agentEffort?: ReasoningEffort | null;
  readonly disabled?: boolean;
  readonly onStage?: ((effort: ReasoningEffort | "") => void) | null;
}) {
  const dial = useDial();
  const wire = wires.find((candidate) => candidate.connection === model.connection);
  const profile = reasoningProfileFor(model.model, {
    ...(wire?.baseUrl === undefined ? {} : { baseUrl: wire.baseUrl }),
    ...wire?.modelCapabilities?.[model.model],
  });

  const rawKv = dial.session?.root.kvs?.reasoningEffort ?? "";
  const selected: ReasoningEffort | "" =
    onStage == null ? (reasoningEffortOf(rawKv) ?? "") : staged !== null ? staged : (seed ?? "");

  if (!profile.supportsReasoning && selected === "") return null;

  const fallbackEffort = agentEffort ?? dial.session?.root.agent?.spec?.reasoningEffort ?? null;
  const effectiveEffort: ReasoningEffort | null = selected === "" ? fallbackEffort : selected;
  const triggerWord = formatReasoningEffortLabel(effectiveEffort);

  const session = dial.session;
  const sessionId = dial.attachedSessionId;
  const kernelConnected = dial.kernelConnected && dial.link == null;
  const canPersist = onStage == null && (session != null ? sessionId != null : kernelConnected);
  const setEffort = (chosen: ReasoningEffort | ""): void => {
    if (onStage != null) {
      onStage(chosen);
      return;
    }
    const nextValue = chosen === "" ? null : chosen;
    if (session != null) {
      if (sessionId == null) return;
      void dial.runtime.sessions.patchSettings({ sessionId, reasoningEffort: nextValue }).catch(() => undefined);
      return;
    }
    if (kernelConnected) {
      void dial.control.kernel.patchConfig({ defaultReasoningEffort: nextValue }).catch(() => undefined);
    }
  };

  const sessionKvModel = (dial.session?.root.kvs?.model ?? "").trim();
  const sessionKvConnection = (dial.session?.root.kvs?.connection ?? "").trim();
  const hasWarmTrajectory =
    onStage == null &&
    dial.session?.root.head != null &&
    (sessionKvModel === "" || sessionKvModel === model.model) &&
    (sessionKvConnection === "" || sessionKvConnection === model.connection);

  const effectiveCurrent: ReasoningEffort | null = (selected === "" ? null : selected) ?? fallbackEffort;
  const efforts =
    selected !== "" && !profile.supportedEfforts.includes(selected)
      ? [...profile.supportedEfforts, selected]
      : profile.supportedEfforts;

  const items: readonly {
    readonly id: "default" | ReasoningEffort;
    readonly label: string;
    readonly targetEffective: ReasoningEffort | null;
  }[] = [
    {
      id: "default",
      label: fallbackEffort != null ? `default (${formatReasoningEffortLabel(fallbackEffort)})` : "default",
      targetEffective: fallbackEffort,
    },
    ...efforts.map((effort) => ({
      id: effort,
      label: formatReasoningEffortLabel(effort),
      targetEffective: effort,
    })),
  ];

  const selectedKey = selected === "" ? "default" : selected;

  return (
    <ReasoningEffortControl
      triggerWord={triggerWord}
      selectedKey={selectedKey}
      disabled={disabled || (onStage == null && !canPersist)}
      options={items.map(({ id, label, targetEffective }) => ({
        id,
        label,
        dropsCache:
          willEffortSwitchDropCache(profile, effectiveCurrent, targetEffective, hasWarmTrajectory) !== "preserve",
      }))}
      onSelect={(key) => {
        if (key === "default") {
          setEffort("");
        } else if (isReasoningEffort(key)) {
          setEffort(key);
        }
      }}
    />
  );
});
