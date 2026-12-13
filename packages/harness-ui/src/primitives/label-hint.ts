import { createContext, useContext, type ReactNode } from "react";

export const FieldLabelHintContext = createContext<ReactNode>(null);

export function useFieldLabelHint(): ReactNode {
  return useContext(FieldLabelHintContext);
}
