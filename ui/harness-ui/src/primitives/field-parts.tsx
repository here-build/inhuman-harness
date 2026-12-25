import { forwardRef } from "react";
import * as Aria from "react-aria-components";

import { cn } from "../lib/cn.js";

// These are semantic providers/render-prop hooks. Their visible children use
// the styled controls; they do not install an overlay or positioning engine.
export {
  Autocomplete as AutocompleteRoot,
  CalendarMonthPicker,
  CalendarYearPicker,
  ColorPicker,
  ComboBoxValue,
} from "react-aria-components";

export const CalendarHeading = forwardRef<HTMLHeadingElement, Aria.CalendarHeadingProps>(
  function CalendarHeadingControl({ className, ...props }, ref) {
    return <Aria.CalendarHeading {...props} ref={ref} className={cn("gp-calendar-heading", className)} />;
  },
);

export const SliderFill = forwardRef<HTMLDivElement, Aria.SliderFillProps>(function SliderFillControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.SliderFill
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-explicit-slider-fill", value))}
    />
  );
});

export const FieldTextArea = forwardRef<HTMLTextAreaElement, Aria.TextAreaProps>(function FieldTextAreaControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.TextArea
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-field-control gp-field-textarea-tall", value))}
    />
  );
});
