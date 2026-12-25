import { forwardRef, type ComponentProps } from "react";
import {
  CheckboxButton as AriaCheckboxButton,
  CheckboxField as AriaCheckboxField,
  RadioButton as AriaRadioButton,
  RadioField as AriaRadioField,
  SwitchButton as AriaSwitchButton,
  SwitchField as AriaSwitchField,
  composeRenderProps,
} from "react-aria-components";

import { choiceClassName, choiceIndicatorClassName } from "./control-styles.js";
import { cn } from "../lib/cn.js";

// RAC 1.22 separates field semantics (description/validation) from its clickable
// label. Keep these composable alongside the existing convenience controls.
const fieldClassName = "gp-choice-field";

export const CheckboxField = forwardRef<HTMLDivElement, ComponentProps<typeof AriaCheckboxField>>(
  function CheckboxFieldControl({ className, ...props }, ref) {
    return (
      <AriaCheckboxField
        {...props}
        ref={ref}
        className={composeRenderProps(className, (value) => cn(fieldClassName, value))}
      />
    );
  },
);

export const RadioField = forwardRef<HTMLDivElement, ComponentProps<typeof AriaRadioField>>(function RadioFieldControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaRadioField
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn(fieldClassName, value))}
    />
  );
});

export const SwitchField = forwardRef<HTMLDivElement, ComponentProps<typeof AriaSwitchField>>(
  function SwitchFieldControl({ className, ...props }, ref) {
    return (
      <AriaSwitchField
        {...props}
        ref={ref}
        className={composeRenderProps(className, (value) => cn(fieldClassName, value))}
      />
    );
  },
);

export const CheckboxButton = forwardRef<HTMLLabelElement, ComponentProps<typeof AriaCheckboxButton>>(
  function CheckboxButtonControl({ children, className, ...props }, ref) {
    return (
      <AriaCheckboxButton
        {...props}
        ref={ref}
        className={composeRenderProps(className, (value) => cn(choiceClassName, value))}
      >
        {composeRenderProps(children, (content, state) => (
          <>
            <span aria-hidden="true" className={choiceIndicatorClassName}>
              {state.isIndeterminate ? "−" : state.isSelected ? "✓" : null}
            </span>
            <span>{content}</span>
          </>
        ))}
      </AriaCheckboxButton>
    );
  },
);

export const RadioButton = forwardRef<HTMLLabelElement, ComponentProps<typeof AriaRadioButton>>(
  function RadioButtonControl({ children, className, ...props }, ref) {
    return (
      <AriaRadioButton
        {...props}
        ref={ref}
        className={composeRenderProps(className, (value) => cn(choiceClassName, value))}
      >
        {composeRenderProps(children, (content) => (
          <>
            <span aria-hidden="true" className={cn(choiceIndicatorClassName, "gp-choice-indicator-round")}>
              <span className="gp-choice-dot gp-choice-dot-round" />
            </span>
            <span>{content}</span>
          </>
        ))}
      </AriaRadioButton>
    );
  },
);

export const SwitchButton = forwardRef<HTMLLabelElement, ComponentProps<typeof AriaSwitchButton>>(
  function SwitchButtonControl({ children, className, ...props }, ref) {
    return (
      <AriaSwitchButton
        {...props}
        ref={ref}
        className={composeRenderProps(className, (value) => cn(choiceClassName, value))}
      >
        {composeRenderProps(children, (content) => (
          <>
            <span aria-hidden="true" className="gp-switch-track gp-switch-track-field">
              <span className="gp-switch-thumb gp-switch-thumb-field" />
            </span>
            <span>{content}</span>
          </>
        ))}
      </AriaSwitchButton>
    );
  },
);
