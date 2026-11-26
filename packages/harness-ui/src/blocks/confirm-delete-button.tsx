import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { Button } from "../primitives/button.js";
import { useVoice } from "../voice/index.js";

export interface ConfirmDeleteButtonProps {
  readonly label?: string;
  readonly ariaLabel: string;
  readonly confirmLabel?: string;
  readonly confirmAriaLabel: string;
  readonly cancelLabel?: string;
  readonly disabled?: boolean;
  readonly onConfirm: () => Promise<unknown> | void;
}

/**
 * Visible two-step destructive confirmation button replacing hidden swipe actions.
 */
export function ConfirmDeleteButton({
  label,
  ariaLabel,
  confirmLabel,
  confirmAriaLabel,
  cancelLabel,
  disabled = false,
  onConfirm,
}: ConfirmDeleteButtonProps) {
  const voice = useVoice();
  const [armed, setArmed] = useState(false);
  const groupRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  const isArmed = armed && !disabled;

  const disarmToTrigger = useCallback(() => {
    restoreFocusRef.current = true;
    setArmed(false);
  }, []);

  useEffect(() => {
    if (!disabled) return;
    restoreFocusRef.current = false;
    setArmed(false);
  }, [disabled]);

  useLayoutEffect(() => {
    if (!isArmed && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [isArmed]);

  useEffect(() => {
    if (!isArmed) return;
    confirmRef.current?.focus();
    const group = groupRef.current;
    if (group == null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      disarmToTrigger();
    };
    group.addEventListener("keydown", onKeyDown);
    return () => group.removeEventListener("keydown", onKeyDown);
  }, [isArmed, disarmToTrigger]);

  const idleLabel = label ?? voice.settings.deleteLabel;
  const confirmText = confirmLabel ?? idleLabel;
  const cancelText = cancelLabel ?? voice.common.cancel;

  if (!isArmed) {
    return (
      <Button
        ref={triggerRef}
        variant="ghost"
        className="confirm-delete-trigger"
        disabled={disabled}
        aria-label={ariaLabel}
        onClick={() => setArmed(true)}
      >
        {idleLabel}
      </Button>
    );
  }

  return (
    <span ref={groupRef} className="settings-actions">
      <Button
        ref={confirmRef}
        variant="danger"
        disabled={disabled}
        aria-label={confirmAriaLabel}
        onClick={() => {
          restoreFocusRef.current = false;
          setArmed(false);
          void onConfirm();
        }}
      >
        {confirmText}
      </Button>
      <Button variant="ghost" disabled={disabled} onClick={disarmToTrigger}>
        {cancelText}
      </Button>
    </span>
  );
}
