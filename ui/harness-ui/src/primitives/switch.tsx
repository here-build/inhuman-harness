import { forwardRef, type ReactNode } from "react";
import { Switch as AriaSwitch, type SwitchProps as AriaSwitchProps } from "react-aria-components";

import { choiceClassName } from "./control-styles.js";
import { cn } from "../lib/cn.js";

export interface SwitchProps extends Omit<AriaSwitchProps, "className" | "children"> {
  className?: string;
  children?: ReactNode;
}

export const Switch = forwardRef<HTMLLabelElement, SwitchProps>(function SwitchControl(
  { children, className, ...props },
  ref,
) {
  return (
    <AriaSwitch {...props} ref={ref} className={cn(choiceClassName, className)}>
      <span aria-hidden="true" className="gp-switch-track">
        <span className="gp-switch-thumb" />
      </span>
      {children != null ? <span>{children}</span> : null}
    </AriaSwitch>
  );
});
