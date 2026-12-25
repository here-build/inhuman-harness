import { forwardRef, type ReactNode } from "react";
import {
  FieldError,
  Label,
  Radio as AriaRadio,
  RadioGroup as AriaRadioGroup,
  Text,
  type RadioGroupProps as AriaRadioGroupProps,
  type RadioProps as AriaRadioProps,
  type ValidationResult,
} from "react-aria-components";

import { choiceClassName, choiceIndicatorClassName } from "./control-styles.js";
import { cn } from "../lib/cn.js";

export interface RadioGroupProps extends Omit<AriaRadioGroupProps, "className" | "children"> {
  label: ReactNode;
  description?: ReactNode;
  errorMessage?: ReactNode | ((validation: ValidationResult) => ReactNode);
  className?: string;
  children: ReactNode;
}

export const RadioGroup = forwardRef<HTMLDivElement, RadioGroupProps>(function RadioGroupControl(
  { label, description, errorMessage, className, children, ...props },
  ref,
) {
  return (
    <AriaRadioGroup {...props} ref={ref} className={cn("gp-field", className)}>
      <Label className="gp-field-caption">{label}</Label>
      {description != null && (
        <Text slot="description" className="gp-field-description">
          {description}
        </Text>
      )}
      <div
        className={cn(
          "gp-radio-items",
          props.orientation === "horizontal" ? "gp-radio-items-horizontal" : "gp-radio-items-vertical",
        )}
      >
        {children}
      </div>
      <FieldError className="gp-field-error">{errorMessage}</FieldError>
    </AriaRadioGroup>
  );
});

export interface RadioProps extends Omit<AriaRadioProps, "className" | "children"> {
  className?: string;
  children: ReactNode;
}

export const Radio = forwardRef<HTMLLabelElement, RadioProps>(function RadioControl(
  { children, className, ...props },
  ref,
) {
  return (
    <AriaRadio {...props} ref={ref} className={cn(choiceClassName, className)}>
      <span aria-hidden="true" className={cn(choiceIndicatorClassName, "gp-choice-indicator-round")}>
        <span className="gp-choice-dot gp-choice-dot-round" />
      </span>
      <span>{children}</span>
    </AriaRadio>
  );
});
