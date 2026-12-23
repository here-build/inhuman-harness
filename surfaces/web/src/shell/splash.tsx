import { useCallback } from "react";
import {
  AuxiliaryOnboardingBlock,
  SplashBlock,
  providerRows,
  resolveOnboardingStage,
  type ExistingProviderModelOption,
} from "@inhuman.tools/harness-ui";
import { observer } from "mobx-react-lite";

import { createConnectFlowPort } from "./connect-step.js";
import { LinkNotice } from "./link-notice.js";
import { useDial } from "../client/context.js";

function collectExistingProviderModels(
  connections: Readonly<Record<string, unknown>> | undefined,
): ExistingProviderModelOption[] {
  if (connections === undefined) return [];
  const out: ExistingProviderModelOption[] = [];
  for (const [connectionId, raw] of Object.entries(connections)) {
    if (connectionId.startsWith("__") || raw == null || typeof raw !== "object") continue;
    const spec = raw as {
      name?: string;
      driver?: { abilityClaim?: readonly string[] } | null;
      configuration?: { model?: unknown };
      live?: { models?: unknown; decisionModels?: unknown };
    };
    if (!spec.driver?.abilityClaim?.includes("completion") && !spec.driver?.abilityClaim?.includes("decision")) continue;
    const connectionName = (spec.name ?? connectionId).trim() || connectionId;
    const decisionModels = Array.isArray(spec.live?.decisionModels)
      ? spec.live.decisionModels.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : [];
    const liveModels = Array.isArray(spec.live?.models)
      ? spec.live.models.filter((m): m is string => typeof m === "string" && m.trim() !== "")
      : [];
    const fallbackModel = typeof spec.configuration?.model === "string" ? spec.configuration.model.trim() : "";
    const combined = [...decisionModels, ...(liveModels.length > 0 ? liveModels : fallbackModel !== "" ? [fallbackModel] : [])];
    const models = [...new Set(combined)];
    for (const model of models) {
      out.push({ connectionId, connectionName, model });
    }
  }
  return out;
}

/** MobX wrapper binding kernel drivers, 3-stage onboarding state, and ConnectFlowPort into SplashBlock / AuxiliaryOnboardingBlock. */
export const Splash = observer(function SplashView() {
  const dial = useDial();
  const root = dial.kernel?.root as
    | {
        drivers?: Record<string, unknown>;
        connections?: Record<string, unknown>;
        kvs?: Record<string, string | undefined>;
      }
    | undefined;

  const stage =
    dial.kernel == null
      ? "completion"
      : resolveOnboardingStage(root?.connections as never, root?.kvs, root?.drivers as never);

  const rows = providerRows(root?.drivers as never, root?.connections as never);
  const port = createConnectFlowPort(dial);
  const onDriversFocus = useCallback((drivers: readonly string[]) => dial.look([], drivers), [dial]);

  if (stage === "decision" || stage === "embedding") {
    const supportsLocalMl = Boolean(root?.drivers && "local-ml" in root.drivers);
    const existingModels = collectExistingProviderModels(root?.connections);

    return (
      <AuxiliaryOnboardingBlock
        key={stage}
        stage={stage}
        supportsLocalMl={supportsLocalMl}
        existingModels={existingModels}
        flowPort={port}
        notice={<LinkNotice />}
        onCreateConnection={async (input) => {
          const res = await dial.control.connections.create({
            source: { kind: "driver", driver: input.driver },
            name: input.name,
            settings: input.settings,
            ...(input.secrets === undefined ? {} : { secrets: input.secrets }),
          });
          if (res.status === "needs_input") {
            return {
              status: "needs_input",
              flow: {
                flowId: res.flowId,
                step: res.step,
                ...(res.expiresAtMs === undefined ? {} : { expiresAtMs: res.expiresAtMs }),
              },
            };
          }
          if (res.status === "cancelled") {
            return { status: "cancelled" };
          }
          const createdSpec = root?.connections?.[res.result.connectionId] as
            { configuration?: { model?: unknown } } | undefined;
          const resolvedModel =
            typeof createdSpec?.configuration?.model === "string"
              ? createdSpec.configuration.model
              : typeof input.settings.model === "string"
                ? input.settings.model
                : undefined;
          return {
            status: "done",
            connectionId: res.result.connectionId,
            ...(resolvedModel === undefined ? {} : { resolvedModel }),
          };
        }}
        onSaveDecision={async ({ connectionId, model }) => {
          const spec = root?.connections?.[connectionId] as { configuration?: { model?: unknown } } | undefined;
          const syncedModel =
            typeof spec?.configuration?.model === "string" ? spec.configuration.model.trim() : "";
          const resolved = model.trim() === "" || model.trim() === connectionId ? syncedModel || model : model;
          await dial.control.kernel.patchConfig({
            decisionConnectionId: connectionId,
            decisionModel: resolved,
            judgeConnectionId: connectionId,
            judgeModel: resolved,
          });
        }}
        onSaveEmbedding={async (selection) => {
          if (selection.mode === "off") {
            await dial.control.kernel.patchConfig({
              embeddingMode: "off",
              embeddingConnectionId: null,
              embeddingModel: null,
              auxiliaryOnboardingDone: true,
            });
          } else {
            const spec = root?.connections?.[selection.connectionId] as
              | { configuration?: { model?: unknown } }
              | undefined;
            const syncedModel =
              typeof spec?.configuration?.model === "string" ? spec.configuration.model.trim() : "";
            const resolved =
              selection.model.trim() === "" || selection.model.trim() === selection.connectionId
                ? syncedModel || selection.model
                : selection.model;
            await dial.control.kernel.patchConfig({
              embeddingMode: selection.mode,
              embeddingConnectionId: selection.connectionId,
              embeddingModel: resolved,
              auxiliaryOnboardingDone: true,
            });
          }
        }}
      />
    );
  }

  return <SplashBlock rows={rows} port={port} notice={<LinkNotice />} onDriversFocus={onDriversFocus} />;
});
