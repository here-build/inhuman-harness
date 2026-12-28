import type { HarnessClient } from "@inhuman.tools/harness-peer/client";
import {
  ConnectStepBlock,
  type ConnectFlowPort,
  type ConnectInitialFlow,
  type ConnectStepStart,
  type ModelPickerPort,
} from "@inhuman.tools/harness-ui";

export type { ConnectFlowPort, ConnectInitialFlow, ConnectStepStart, ModelPickerPort } from "@inhuman.tools/harness-ui";

export type FlowCapableDial = {
  readonly kernelConnected: boolean;
  readonly link: unknown;
  readonly control: Pick<HarnessClient["control"], "connections">;
  readonly flow: Pick<HarnessClient["flow"], "submit" | "cancel">;
};

/** Adapts an HTTP oRPC v2 Dial into the {@link ConnectFlowPort} required by `harness-ui` connection blocks. */
export function createConnectFlowPort(dial: FlowCapableDial): ConnectFlowPort | null {
  if (!dial.kernelConnected || dial.link != null) return null;
  return {
    startCreate: (start) =>
      dial.control.connections.create({
        source:
          start.mcpInput !== undefined
            ? { kind: "mcp", input: start.mcpInput }
            : { kind: "driver", driver: start.driver },
        ...(start.name.trim() === "" ? {} : { name: start.name }),
        ...(start.settings === undefined ? {} : { settings: start.settings }),
      }),
    startAuth: (connectionId) => dial.control.connections.startAuth({ connectionId }),
    submitFlow: (flowId, answer) => dial.flow.submit({ flowId, answer }),
    cancelFlow: (flowId) => dial.flow.cancel({ flowId }),
  };
}

/** Adapts an HTTP oRPC v2 Dial into {@link ModelPickerPort} for reauth flows and deleting connections. */
export function createModelPickerPort(dial: FlowCapableDial): ModelPickerPort | null {
  const base = createConnectFlowPort(dial);
  if (base == null) return null;
  return {
    ...base,
    deleteConnection: (connectionId) => dial.control.connections.delete({ connectionId }),
  };
}

/** Web adapter connecting HTTP oRPC v2 connection/auth flows into ConnectStepBlock. */
export function ConnectStep({
  start,
  port,
  initialFlow,
  submitLabel,
  onDone,
  onCancel,
}: {
  readonly start: ConnectStepStart;
  readonly port: ConnectFlowPort | null;
  readonly initialFlow?: ConnectInitialFlow;
  readonly submitLabel?: string;
  readonly onDone: (connectionId: string) => void;
  readonly onCancel: () => void;
}) {
  if (port == null) return null;
  return (
    <ConnectStepBlock
      start={start}
      port={port}
      initialFlow={initialFlow}
      submitLabel={submitLabel}
      onDone={onDone}
      onCancel={onCancel}
    />
  );
}
