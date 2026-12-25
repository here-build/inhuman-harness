import { forwardRef, type ComponentProps, type ReactNode } from "react";
import {
  FieldError,
  Input as AriaInput,
  Label,
  Text,
  TextArea as AriaTextArea,
  TextField as AriaTextField,
  type TextFieldProps as AriaTextFieldProps,
  type ValidationResult,
} from "react-aria-components";

import { fieldControlClassName } from "./input.js";
import { useFieldLabelHint } from "./label-hint.js";
import { cn } from "../lib/cn.js";

export interface TextFieldProps extends Omit<AriaTextFieldProps, "children" | "className" | "spellCheck"> {
  label: ReactNode;
  description?: ReactNode;
  errorMessage?: ReactNode | ((validation: ValidationResult) => ReactNode);
  placeholder?: string;
  spellCheck?: ComponentProps<typeof AriaInput>["spellCheck"];
  className?: string;
  inputClassName?: string;
  multiline?: boolean;
  rows?: number;
}

// RAC owns the input's name, value, validation, and aria-describedby links.
// Labels are always present; placeholders are hints, not replacements.
export const TextField = forwardRef<HTMLInputElement | HTMLTextAreaElement, TextFieldProps>(function TextFieldControl(
  {
    label,
    description,
    errorMessage,
    placeholder,
    spellCheck,
    className,
    inputClassName,
    multiline,
    rows = 3,
    ...props
  },
  ref,
) {
  const hint = useFieldLabelHint();
  return (
    <AriaTextField {...props} className={cn("gp-field", className)}>
      {hint == null ? (
        <Label className="gp-field-caption">{label}</Label>
      ) : (
        <div className="gp-field-label-row">
          <Label className="gp-field-caption">{label}</Label>
          {hint}
        </div>
      )}
      {multiline ? (
        <AriaTextArea
          ref={ref as ComponentProps<typeof AriaTextArea>["ref"]}
          className={cn(fieldControlClassName, "gp-field-textarea", inputClassName)}
          placeholder={placeholder}
          spellCheck={spellCheck}
          rows={rows}
        />
      ) : (
        <AriaInput
          ref={ref as ComponentProps<typeof AriaInput>["ref"]}
          className={cn(fieldControlClassName, "gp-field-input", inputClassName)}
          placeholder={placeholder}
          spellCheck={spellCheck}
        />
      )}
      {description != null && (
        <Text slot="description" className="gp-field-description">
          {description}
        </Text>
      )}
      <FieldError className="gp-field-error">{errorMessage}</FieldError>
    </AriaTextField>
  );
});
