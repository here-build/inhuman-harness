import { forwardRef, useRef, type ButtonHTMLAttributes, type KeyboardEvent } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { mergeProps, useButton, useFocusRing, useObjectRef, type AriaButtonProps } from "react-aria";

import { cn } from "../lib/cn.js";

const actionButtonBase = "touch-target label gp-btn-action";

export const buttonVariants = cva("gp-btn", {
  variants: {
    variant: {
      default: cn(actionButtonBase, "gp-btn-default"),
      danger: cn(actionButtonBase, "gp-btn-danger"),
      secondary: cn(actionButtonBase, "gp-btn-secondary"),
      ghost: cn(actionButtonBase, "gp-btn-ghost"),
      content: "gp-btn-content",
    },
  },
  defaultVariants: { variant: "default" },
});

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> &
  VariantProps<typeof buttonVariants> & {
    onPress?: AriaButtonProps["onPress"];
    isBusy?: boolean;
  };

// Keep native events and form/popover attributes: existing callers use onClick,
// submit buttons, and refs. useButton normalizes press/keyboard behavior instead
// of changing this public surface to RAC's event API.
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function ButtonControl(
  {
    className,
    variant,
    type = "button",
    disabled = false,
    isBusy = false,
    onPress,
    onClick,
    onKeyDown,
    onKeyUp,
    tabIndex,
    ...props
  },
  forwardedRef,
) {
  const ref = useObjectRef(forwardedRef);
  const keyboardClickSuppressed = useRef(false);
  const isDisabled = disabled || isBusy;
  const { buttonProps, isPressed } = useButton(
    {
      type,
      isDisabled,
      onPressStart(event) {
        event.continuePropagation();
      },
      onPressEnd(event) {
        event.continuePropagation();
      },
      onPress(event) {
        event.continuePropagation();
        onPress?.(event);
        // Restore only keyboard clicks suppressed by useButton. A native click
        // during the press reaches onClick without re-entering onPress. macOS
        // Enter and submit/reset buttons retain their browser default activation.
        if (event.pointerType === "keyboard" && type === "button" && keyboardClickSuppressed.current) {
          if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) {
            ref.current?.dispatchEvent(
              new MouseEvent("click", {
                bubbles: true,
                cancelable: true,
                shiftKey: event.shiftKey,
                ctrlKey: event.ctrlKey,
                altKey: event.altKey,
                metaKey: event.metaKey,
              }),
            );
          } else {
            ref.current?.click();
          }
        }
      },
    },
    ref,
  );
  const { focusProps, isFocusVisible } = useFocusRing();
  return (
    <button
      {...mergeProps(props, buttonProps, focusProps, {
        tabIndex,
        onClick: isDisabled ? undefined : onClick,
      })}
      onKeyDown={(event: KeyboardEvent<HTMLButtonElement>) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) {
          keyboardClickSuppressed.current = false;
          return;
        }
        buttonProps.onKeyDown?.(event);
        if (event.key === "Enter" || event.key === " ") {
          keyboardClickSuppressed.current = event.defaultPrevented;
        }
      }}
      onKeyUp={(event: KeyboardEvent<HTMLButtonElement>) => {
        onKeyUp?.(event);
        if (!event.defaultPrevented) buttonProps.onKeyUp?.(event);
      }}
      ref={ref}
      data-ui="button"
      data-variant={variant ?? "default"}
      className={cn(buttonVariants({ variant }), className)}
      aria-busy={isBusy ? true : props["aria-busy"]}
      data-busy={isBusy || undefined}
      data-disabled={disabled || isBusy || undefined}
      data-pressed={isPressed || undefined}
      data-focus-visible={isFocusVisible || undefined}
    />
  );
});
