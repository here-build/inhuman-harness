import { forwardRef, type ReactNode } from "react";
import { Dialog as AriaDialog, Modal, ModalOverlay } from "react-aria-components";

import { cn } from "../lib/cn.js";
import { EMPHASIS_BOUNDARY, PROMINENCE_BOUNDARY, SURFACE_BOUNDARY } from "../theme/index.js";

/** Props for the unified {@link ModalDialog} top-level modal overlay primitive. */
export interface ModalDialogProps {
  readonly isOpen: boolean;
  readonly onOpenChange: (isOpen: boolean) => void;
  readonly isDismissable?: boolean;
  readonly isKeyboardDismissDisabled?: boolean;
  readonly className?: string;
  readonly overlayClassName?: string;
  readonly "aria-label"?: string;
  readonly "aria-labelledby"?: string;
  readonly "aria-describedby"?: string;
  readonly "data-state"?: string;
  readonly children: ReactNode;
}

/**
 * Unified accessible modal dialog built on public React Aria `<ModalOverlay>`,
 * `<Modal>`, and `<Dialog>` primitives so portaled overlays share one stacking context.
 */
export const ModalDialog = forwardRef<HTMLElement, ModalDialogProps>(function ModalDialogControl(
  {
    isOpen,
    onOpenChange,
    isDismissable = true,
    isKeyboardDismissDisabled = false,
    className,
    overlayClassName,
    "aria-label": ariaLabel,
    "aria-labelledby": ariaLabelledBy,
    "aria-describedby": ariaDescribedBy,
    "data-state": dataState,
    children,
  },
  ref,
) {
  return (
    <ModalOverlay
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      isDismissable={isDismissable}
      isKeyboardDismissDisabled={isKeyboardDismissDisabled}
      className={cn("gp-modal-overlay", overlayClassName)}
    >
      <Modal className="gp-modal">
        <AriaDialog
          ref={ref}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          data-state={dataState}
          className={cn("gp-modal-dialog", SURFACE_BOUNDARY, PROMINENCE_BOUNDARY, EMPHASIS_BOUNDARY, className)}
        >
          {children}
        </AriaDialog>
      </Modal>
    </ModalOverlay>
  );
});
