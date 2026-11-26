import {
  ModelPickerBlock,
  type ModelChoiceItem,
  type ModelPickerPort,
  type ModelWireItem,
  type ProviderRow,
} from "@inhuman.tools/harness-ui";

export interface ModelPickerProps {
  readonly wires: readonly ModelWireItem[];
  readonly providers?: readonly ProviderRow[];
  readonly current: ModelChoiceItem;
  readonly disabled: boolean;
  readonly port: ModelPickerPort | null;
  readonly onChoose: (choice: ModelChoiceItem) => void;
  readonly onLook: (connections: readonly string[], drivers: readonly string[]) => void;
}

/** Web adapter connecting HTTP oRPC v2 ports into ModelPickerBlock. */
export function ModelPicker({ wires, current, disabled, port, onChoose, onLook }: ModelPickerProps) {
  return (
    <ModelPickerBlock
      wires={wires}
      current={current}
      disabled={disabled}
      port={port}
      onChoose={onChoose}
      onLook={onLook}
    />
  );
}
