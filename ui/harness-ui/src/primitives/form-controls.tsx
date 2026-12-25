import { forwardRef } from "react";
import * as Aria from "react-aria-components";

import { buttonVariants } from "./button.js";
import { fieldControlClassName } from "./input.js";
import { cn } from "../lib/cn.js";

const field = "gp-field";
const thumb = "gp-slider-thumb";

// Preserve RAC's render props, slots, validation wiring, and controlled/uncontrolled APIs.
// Field labels are content, not commands: only buttons use the petite-cap label class.
export const Form = forwardRef<HTMLFormElement, Aria.FormProps>(function FormControl({ className, ...props }, ref) {
  return <Aria.Form {...props} ref={ref} className={cn("gp-form", className)} />;
});

export const Label = forwardRef<HTMLLabelElement, Aria.LabelProps>(function LabelControl({ className, ...props }, ref) {
  return <Aria.Label {...props} ref={ref} className={cn("gp-field-caption", className)} />;
});

export const Description = forwardRef<HTMLElement, Aria.TextProps>(function DescriptionControl(
  { className, ...props },
  ref,
) {
  return <Aria.Text slot="description" {...props} ref={ref} className={cn("gp-field-description", className)} />;
});

export const FieldError = forwardRef<HTMLDivElement, Aria.FieldErrorProps>(function FieldErrorControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.FieldError
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-field-error", value))}
    />
  );
});

export const Group = forwardRef<HTMLDivElement, Aria.GroupProps>(function GroupControl({ className, ...props }, ref) {
  return (
    <Aria.Group {...props} ref={ref} className={Aria.composeRenderProps(className, (value) => cn("gp-group", value))} />
  );
});

export const FieldInput = forwardRef<HTMLInputElement, Aria.InputProps>(function FieldInputControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.Input
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) =>
        cn(fieldControlClassName, "gp-field-input gp-field-input-flex", value),
      )}
    />
  );
});

// Use slot="increment" / "decrement" in NumberField. In SearchField the button clears it.
export const FieldButton = forwardRef<HTMLButtonElement, Aria.ButtonProps>(function FieldButtonControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.Button
      {...props}
      ref={ref}
      data-ui="button"
      data-variant="secondary"
      className={Aria.composeRenderProps(className, (value) =>
        cn(buttonVariants({ variant: "secondary" }), "gp-field-button", value),
      )}
    />
  );
});

export const SearchField = forwardRef<HTMLDivElement, Aria.SearchFieldProps>(function SearchFieldControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.SearchField
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn(field, value))}
    />
  );
});

export const NumberField = forwardRef<HTMLDivElement, Aria.NumberFieldProps>(function NumberFieldControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.NumberField
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn(field, "gp-tabular", value))}
    />
  );
});

export const Slider = forwardRef<HTMLDivElement, Aria.SliderProps>(function SliderControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.Slider
      {...props}
      ref={ref}
      data-ui="slider"
      className={Aria.composeRenderProps(className, (value) => cn(field, "gp-slider", value))}
    />
  );
});

export const SliderTrack = forwardRef<HTMLDivElement, Aria.SliderTrackProps>(function SliderTrackControl(
  { className, children, ...props },
  ref,
) {
  return (
    <Aria.SliderTrack
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-slider-track", value))}
    >
      {Aria.composeRenderProps(children, (content, { state, orientation }) => {
        const start = state.values.length > 1 ? state.getThumbPercent(0) * 100 : 0;
        const end = state.getThumbPercent(Math.max(0, state.values.length - 1)) * 100;
        const size = Math.max(0, end - start);
        const fillStyle =
          orientation === "vertical"
            ? { bottom: `${start}%`, height: `${size}%` }
            : { left: `${start}%`, width: `${size}%` };
        return (
          <>
            <div aria-hidden="true" className="gp-slider-fill" style={fillStyle} />
            {content}
          </>
        );
      })}
    </Aria.SliderTrack>
  );
});

export const SliderThumb = forwardRef<HTMLDivElement, Aria.SliderThumbProps>(function SliderThumbControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.SliderThumb
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn(thumb, value))}
    />
  );
});

export const SliderOutput = forwardRef<HTMLOutputElement, Aria.SliderOutputProps>(function SliderOutputControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.SliderOutput
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-slider-output", value))}
    />
  );
});

export const Meter = forwardRef<HTMLDivElement, Aria.MeterProps>(function MeterControl(
  { className, children, ...props },
  ref,
) {
  return (
    <Aria.Meter {...props} ref={ref} className={Aria.composeRenderProps(className, (value) => cn(field, value))}>
      {Aria.composeRenderProps(children, (content, { percentage }) => (
        <>
          {content}
          <div aria-hidden="true" className="gp-meter-track">
            <div className="gp-meter-fill" style={{ width: `${percentage}%` }} />
          </div>
        </>
      ))}
    </Aria.Meter>
  );
});

export const ProgressBar = forwardRef<HTMLDivElement, Aria.ProgressBarProps>(function ProgressBarControl(
  { className, children, ...props },
  ref,
) {
  return (
    <Aria.ProgressBar {...props} ref={ref} className={Aria.composeRenderProps(className, (value) => cn(field, value))}>
      {Aria.composeRenderProps(children, (content, { percentage, isIndeterminate }) => (
        <>
          {content}
          <div aria-hidden="true" className="gp-meter-track">
            <div
              className={cn("gp-meter-fill", isIndeterminate && "gp-meter-fill-indeterminate")}
              style={isIndeterminate ? undefined : { width: `${percentage}%` }}
            />
          </div>
        </>
      ))}
    </Aria.ProgressBar>
  );
});

export const CheckboxGroup = forwardRef<HTMLDivElement, Aria.CheckboxGroupProps>(function CheckboxGroupControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.CheckboxGroup
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn(field, "gp-checkbox-group", value))}
    />
  );
});

export const ToggleButton = forwardRef<HTMLButtonElement, Aria.ToggleButtonProps>(function ToggleButtonControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ToggleButton
      {...props}
      ref={ref}
      data-ui="button"
      data-variant="secondary"
      className={Aria.composeRenderProps(className, (value) =>
        cn(buttonVariants({ variant: "secondary" }), "gp-toggle-button", value),
      )}
    />
  );
});

export const ToggleButtonGroup = forwardRef<HTMLDivElement, Aria.ToggleButtonGroupProps>(
  function ToggleButtonGroupControl({ className, ...props }, ref) {
    return (
      <Aria.ToggleButtonGroup
        {...props}
        ref={ref}
        className={Aria.composeRenderProps(className, (value) => cn("gp-toggle-group", value))}
      />
    );
  },
);

// Color surfaces intentionally display the edited color. All surrounding chrome stays neutral.
// RAC supplies the gradient, thumb positioning, native range inputs, and channel names.
export const ColorArea = forwardRef<HTMLDivElement, Aria.ColorAreaProps>(function ColorAreaControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorArea
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-color-area", value))}
    />
  );
});

export const ColorField = forwardRef<HTMLDivElement, Aria.ColorFieldProps>(function ColorFieldControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorField {...props} ref={ref} className={Aria.composeRenderProps(className, (value) => cn(field, value))} />
  );
});

export const ColorSlider = forwardRef<HTMLDivElement, Aria.ColorSliderProps>(function ColorSliderControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorSlider
      {...props}
      ref={ref}
      data-ui="color-slider"
      className={Aria.composeRenderProps(className, (value) => cn(field, "gp-slider", value))}
    />
  );
});

export const ColorSliderTrack = forwardRef<HTMLDivElement, Aria.SliderTrackProps>(function ColorSliderTrackControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.SliderTrack
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-color-slider-track gp-slider-track", value))}
    />
  );
});

export const ColorThumb = forwardRef<HTMLDivElement, Aria.ColorThumbProps>(function ColorThumbControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorThumb
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn(thumb, "gp-color-thumb", value))}
    />
  );
});

export const ColorSwatch = forwardRef<HTMLDivElement, Aria.ColorSwatchProps>(function ColorSwatchControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorSwatch
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-color-swatch", value))}
    />
  );
});

export const ColorSwatchPicker = forwardRef<HTMLDivElement, Aria.ColorSwatchPickerProps>(
  function ColorSwatchPickerControl({ className, ...props }, ref) {
    return (
      <Aria.ColorSwatchPicker
        {...props}
        ref={ref}
        className={Aria.composeRenderProps(className, (value) => cn("gp-color-swatch-picker", value))}
      />
    );
  },
);

export const ColorSwatchPickerItem = forwardRef<HTMLDivElement, Aria.ColorSwatchPickerItemProps>(
  function ColorSwatchPickerItemControl({ className, children, ...props }, ref) {
    return (
      <Aria.ColorSwatchPickerItem
        {...props}
        ref={ref}
        className={Aria.composeRenderProps(className, (value) => cn("gp-color-swatch-item", value))}
      >
        {children ?? <ColorSwatch />}
      </Aria.ColorSwatchPickerItem>
    );
  },
);

export const ColorWheel = forwardRef<HTMLDivElement, Aria.ColorWheelProps>(function ColorWheelControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorWheel
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-color-wheel", value))}
    />
  );
});

// The wheel is circular because hue wraps; ordinary controls remain rectangular.
export const ColorWheelTrack = forwardRef<HTMLDivElement, Aria.ColorWheelTrackProps>(function ColorWheelTrackControl(
  { className, ...props },
  ref,
) {
  return (
    <Aria.ColorWheelTrack
      {...props}
      ref={ref}
      className={Aria.composeRenderProps(className, (value) => cn("gp-color-wheel-track", value))}
    />
  );
});
