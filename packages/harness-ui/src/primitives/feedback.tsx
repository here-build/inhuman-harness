import { forwardRef, type ComponentPropsWithoutRef, type RefAttributes } from "react";
import {
  Dialog as AriaDialog,
  DropZone as AriaDropZone,
  UNSTABLE_Toast as AriaToast,
  UNSTABLE_ToastContent as AriaToastContent,
  UNSTABLE_ToastRegion as AriaToastRegion,
  composeRenderProps,
  type DialogProps,
  type DropZoneProps,
  type ToastProps,
  type ToastRegionProps,
} from "react-aria-components";

import { cn } from "../lib/cn.js";

// These are semantic/interaction contexts, not positioned overlays. FileTrigger
// styles its visible pressable child (FieldButton), not the hidden file input.
export { FileTrigger, TooltipTrigger } from "react-aria-components";

// RAC 1.22 exposes toast APIs only under UNSTABLE names. Keep that dependency
// explicit here while providing the same typed queue and content API to callers.
export { UNSTABLE_ToastQueue as ToastQueue } from "react-aria-components";

// Standalone semantics only: ModalDialog owns modal backdrop dismissal,
// keyboard handling, and focus restoration. RAC Dialog provides ARIA semantics here.
export const Dialog = forwardRef<HTMLElement, DialogProps>(function DialogControl({ className, ...props }, ref) {
  return <AriaDialog {...props} ref={ref} className={cn("gp-dialog-surface", className)} />;
});

export const DropZone = forwardRef<HTMLDivElement, DropZoneProps>(function DropZoneControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaDropZone
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("gp-drop-zone", value))}
    />
  );
});

export function ToastRegion<T>({ className, ...props }: ToastRegionProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaToastRegion {...props} className={composeRenderProps(className, (value) => cn("gp-toast-region", value))} />
  );
}

export function Toast<T>({ className, ...props }: ToastProps<T> & RefAttributes<HTMLDivElement>) {
  return <AriaToast {...props} className={composeRenderProps(className, (value) => cn("gp-toast", value))} />;
}

export const ToastContent: typeof AriaToastContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof AriaToastContent>
>(function ToastContentControl({ className, ...props }, ref) {
  return <AriaToastContent {...props} ref={ref} className={cn("gp-toast-content", className)} />;
});
