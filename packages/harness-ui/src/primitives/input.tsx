import {
  forwardRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type InputHTMLAttributes,
  type MutableRefObject,
  type Ref,
  type TextareaHTMLAttributes,
} from "react";
import { Input as AriaInput, TextArea as AriaTextArea } from "react-aria-components";

import { cn } from "../lib/cn.js";

const useIsomorphicLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect;

function supportsFieldSizing(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") {
    ref(value);
  } else if (ref != null) {
    (ref as MutableRefObject<T | null>).current = value;
  }
}

export const fieldControlClassName = "gp-field-control";

// These low-level controls deliberately retain the entire native input API
// (including non-text types and native ChangeEvents). Use TextField for a
// persistently labeled text input with RAC description/validation wiring.
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function InputControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaInput
      {...props}
      ref={ref}
      data-ui="input"
      className={cn(fieldControlClassName, className)}
      data-disabled={props.disabled ? true : undefined}
      data-invalid={props["aria-invalid"] === true || props["aria-invalid"] === "true" || undefined}
    />
  );
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  function TextareaField({ className, onInput, ...props }, ref) {
    const innerRef = useRef<HTMLTextAreaElement | null>(null);
    const lastWidth = useRef<number>(-1);

    const syncAutoHeight = useCallback((el: HTMLTextAreaElement | null) => {
      if (el == null || supportsFieldSizing()) return;
      el.style.height = "auto";
      const target = el.scrollHeight;
      if (target <= 0) {
        el.style.height = "";
        return;
      }
      const maxH = Number.parseFloat(getComputedStyle(el).maxHeight);
      el.style.height = Number.isFinite(maxH) && maxH > 0 ? `${Math.min(target, maxH)}px` : `${target}px`;
    }, []);

    const setRefs = useCallback(
      (node: HTMLTextAreaElement | null) => {
        innerRef.current = node;
        assignRef(ref, node);
      },
      [ref],
    );

    useIsomorphicLayoutEffect(() => {
      syncAutoHeight(innerRef.current);
    }, [props.value, props.defaultValue, syncAutoHeight]);

    useEffect(() => {
      const node = innerRef.current;
      if (node == null || supportsFieldSizing() || typeof ResizeObserver !== "function") return;
      lastWidth.current = node.clientWidth;
      const observer = new ResizeObserver(() => {
        const width = node.clientWidth;
        if (width === lastWidth.current) return;
        lastWidth.current = width;
        syncAutoHeight(node);
      });
      observer.observe(node);
      return () => observer.disconnect();
    }, [syncAutoHeight]);

    return (
      <AriaTextArea
        {...props}
        ref={setRefs}
        className={cn(fieldControlClassName, "composer-field gp-textarea", className)}
        data-disabled={props.disabled ? true : undefined}
        data-invalid={props["aria-invalid"] === true || props["aria-invalid"] === "true" || undefined}
        onInput={(event) => {
          syncAutoHeight(event.currentTarget);
          onInput?.(event);
        }}
      />
    );
  },
);
