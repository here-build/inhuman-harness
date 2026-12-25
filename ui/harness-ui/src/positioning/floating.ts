import { useLayoutEffect, type RefObject } from "react";
import {
  autoUpdate,
  computePosition,
  flip,
  offset as offsetMiddleware,
  shift,
  size,
  type Placement,
} from "@floating-ui/react-dom";

export { autoUpdate } from "@floating-ui/react-dom";

/** Supported placements for top-layer floating popovers and tooltips without CSS Anchors. */
export type FloatingPlacement =
  | "bottom-start"
  | "bottom-end"
  | "bottom"
  | "top-start"
  | "top-end"
  | "top"
  | "right-start"
  | "right-end"
  | "left-start"
  | "left-end";

export interface RectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface SizeLike {
  readonly width: number;
  readonly height: number;
}

export interface FloatingPositionInput {
  readonly triggerRect: RectLike;
  readonly floatingSize: SizeLike;
  readonly viewport: SizeLike;
  readonly placement?: string;
  readonly offset?: number;
  readonly viewportMargin?: number;
  readonly matchTriggerWidth?: boolean;
  readonly dir?: "ltr" | "rtl";
  readonly viewportOffset?: { readonly x: number; readonly y: number };
}

export interface FloatingPositionResult {
  readonly x: number;
  readonly y: number;
  readonly maxHeight: number;
  readonly maxWidth: number;
  readonly triggerWidth: number;
  readonly resolvedPlacement: FloatingPlacement;
  readonly transformOrigin: string;
}

const PLACEMENT_ALIASES: Readonly<Record<string, FloatingPlacement>> = {
  "bottom-start": "bottom-start",
  "bottom start": "bottom-start",
  "bottom left": "bottom-start",
  "bottom-end": "bottom-end",
  "bottom end": "bottom-end",
  "bottom right": "bottom-end",
  bottom: "bottom",
  "top-start": "top-start",
  "top start": "top-start",
  "top left": "top-start",
  "top-end": "top-end",
  "top end": "top-end",
  "top right": "top-end",
  top: "top",
  "right-start": "right-start",
  "right start": "right-start",
  "right top": "right-start",
  right: "right-start",
  "end top": "right-start",
  "end start": "right-start",
  end: "right-start",
  "right-end": "right-end",
  "right end": "right-end",
  "right bottom": "right-end",
  "end bottom": "right-end",
  "end end": "right-end",
  "left-start": "left-start",
  "left start": "left-start",
  "left top": "left-start",
  left: "left-start",
  "start top": "left-start",
  "start start": "left-start",
  start: "left-start",
  "left-end": "left-end",
  "left end": "left-end",
  "left bottom": "left-end",
  "start bottom": "left-end",
  "start end": "left-end",
};

const RTL_LOGICAL_ALIASES: Readonly<Record<string, FloatingPlacement | undefined>> = {
  "end top": "left-start",
  "end start": "left-start",
  end: "left-start",
  "end bottom": "left-end",
  "end end": "left-end",
  "start top": "right-start",
  "start start": "right-start",
  start: "right-start",
  "start bottom": "right-end",
  "start end": "right-end",
};

/**
 * Normalizes hyphenated, space-separated, or logical placement strings (such as RAC's
 * `"bottom start"` or `"end top"`) into a canonical {@link FloatingPlacement}.
 */
export function normalizePlacement(
  placement: unknown,
  fallback: FloatingPlacement = "bottom-start",
  dir: "ltr" | "rtl" = "ltr",
): FloatingPlacement {
  if (typeof placement !== "string") return fallback;
  const key = placement.trim().toLowerCase().replaceAll(/\s+/g, " ");
  if (dir === "rtl") {
    const rtlMatch = RTL_LOGICAL_ALIASES[key];
    if (rtlMatch != null) return rtlMatch;
  }
  return PLACEMENT_ALIASES[key] ?? fallback;
}

const FLIPPED_PLACEMENT: Readonly<Record<FloatingPlacement, FloatingPlacement>> = {
  "bottom-start": "top-start",
  "bottom-end": "top-end",
  bottom: "top",
  "top-start": "bottom-start",
  "top-end": "bottom-end",
  top: "bottom",
  "right-start": "left-start",
  "right-end": "left-end",
  "left-start": "right-start",
  "left-end": "right-end",
};

const ORIGIN_BY_PLACEMENT: Readonly<Record<FloatingPlacement, string>> = {
  "bottom-start": "top left",
  "bottom-end": "top right",
  bottom: "top center",
  "top-start": "bottom left",
  "top-end": "bottom right",
  top: "bottom center",
  "right-start": "top left",
  "right-end": "bottom left",
  "left-start": "top right",
  "left-end": "bottom right",
};

const RTL_ORIGIN_BY_PLACEMENT: Readonly<Record<FloatingPlacement, string>> = {
  "bottom-start": "top right",
  "bottom-end": "top left",
  bottom: "top center",
  "top-start": "bottom right",
  "top-end": "bottom left",
  top: "bottom center",
  "right-start": "top left",
  "right-end": "bottom left",
  "left-start": "top right",
  "left-end": "bottom right",
};

function flipPlacement(placement: FloatingPlacement): FloatingPlacement {
  return FLIPPED_PLACEMENT[placement];
}

function originForPlacement(placement: FloatingPlacement, dir: "ltr" | "rtl" = "ltr"): string {
  return dir === "rtl" ? RTL_ORIGIN_BY_PLACEMENT[placement] : ORIGIN_BY_PLACEMENT[placement];
}

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * Pure geometry solver for Safari 18.7+ viewport-clamped popovers and tooltips.
 * Flips across the primary axis when the opposite side has more room and the
 * preferred side overflows the viewport.
 */
export function computeFloatingPosition({
  triggerRect,
  floatingSize,
  viewport,
  placement = "bottom-start",
  offset = 4,
  viewportMargin = 8,
  matchTriggerWidth = false,
  dir = "ltr",
  viewportOffset = { x: 0, y: 0 },
}: FloatingPositionInput): FloatingPositionResult {
  const safeViewportW = viewport.width > 0 ? viewport.width : 1024;
  const safeViewportH = viewport.height > 0 ? viewport.height : 768;
  const originX = Number.isFinite(viewportOffset.x) ? viewportOffset.x : 0;
  const originY = Number.isFinite(viewportOffset.y) ? viewportOffset.y : 0;
  const minX = originX + viewportMargin;
  const minY = originY + viewportMargin;
  const maxRight = originX + safeViewportW - viewportMargin;
  const maxBottom = originY + safeViewportH - viewportMargin;

  const effectiveWidth = matchTriggerWidth ? Math.max(floatingSize.width, triggerRect.width) : floatingSize.width;
  const effectiveHeight = floatingSize.height;

  const spaceBelow = Math.max(0, maxBottom - triggerRect.bottom - offset);
  const spaceAbove = Math.max(0, triggerRect.top - offset - minY);
  const spaceRight = Math.max(0, maxRight - triggerRect.right - offset);
  const spaceLeft = Math.max(0, triggerRect.left - offset - minX);

  const normalizedPlacement = normalizePlacement(placement, "bottom-start", dir);
  let resolvedPlacement = normalizedPlacement;
  if (
    normalizedPlacement.startsWith("bottom") &&
    effectiveHeight > 0 &&
    effectiveHeight > spaceBelow &&
    spaceAbove > spaceBelow
  ) {
    resolvedPlacement = flipPlacement(normalizedPlacement);
  } else if (
    normalizedPlacement.startsWith("top") &&
    effectiveHeight > 0 &&
    effectiveHeight > spaceAbove &&
    spaceBelow > spaceAbove
  ) {
    resolvedPlacement = flipPlacement(normalizedPlacement);
  } else if (
    normalizedPlacement.startsWith("right") &&
    effectiveWidth > 0 &&
    effectiveWidth > spaceRight &&
    spaceLeft > spaceRight
  ) {
    resolvedPlacement = flipPlacement(normalizedPlacement);
  } else if (
    normalizedPlacement.startsWith("left") &&
    effectiveWidth > 0 &&
    effectiveWidth > spaceLeft &&
    spaceRight > spaceLeft
  ) {
    resolvedPlacement = flipPlacement(normalizedPlacement);
  }

  let x: number;
  let y: number;
  let maxHeight = Math.max(96, safeViewportH - viewportMargin * 2);

  if (resolvedPlacement.startsWith("bottom") || resolvedPlacement.startsWith("top")) {
    const isTop = resolvedPlacement.startsWith("top");
    maxHeight = Math.max(96, isTop ? spaceAbove : spaceBelow);
    const renderedHeight = Math.min(effectiveHeight, maxHeight);
    y = isTop ? triggerRect.top - offset - renderedHeight : triggerRect.bottom + offset;

    if (resolvedPlacement === "top" || resolvedPlacement === "bottom") {
      x = triggerRect.left + (triggerRect.width - effectiveWidth) / 2;
    } else {
      const alignEnd = dir === "rtl" ? resolvedPlacement.endsWith("-start") : resolvedPlacement.endsWith("-end");
      x = alignEnd ? triggerRect.right - effectiveWidth : triggerRect.left;
    }

    x = clamp(x, minX, Math.max(minX, maxRight - effectiveWidth));
    y = clamp(y, minY, Math.max(minY, maxBottom - renderedHeight));
  } else {
    const isLeft = resolvedPlacement.startsWith("left");
    x = isLeft ? triggerRect.left - offset - effectiveWidth : triggerRect.right + offset;
    y = resolvedPlacement.endsWith("-end") ? triggerRect.bottom - effectiveHeight : triggerRect.top;

    x = clamp(x, minX, Math.max(minX, maxRight - effectiveWidth));
    y = clamp(y, minY, Math.max(minY, maxBottom - effectiveHeight));
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    maxHeight: Math.round(maxHeight),
    maxWidth: Math.round(Math.max(120, safeViewportW - viewportMargin * 2)),
    triggerWidth: Math.round(triggerRect.width),
    resolvedPlacement,
    transformOrigin: originForPlacement(resolvedPlacement, dir),
  };
}

export interface UseFloatingPositionOptions {
  readonly triggerRef: RefObject<Element | null> | undefined;
  readonly floatingRef: RefObject<HTMLElement | null>;
  readonly isOpen: boolean;
  readonly placement?: string;
  readonly offset?: number;
  readonly viewportMargin?: number;
  readonly matchTriggerWidth?: boolean;
}

function readViewport(): { width: number; height: number; offsetX: number; offsetY: number } {
  const vv = window.visualViewport;
  if (vv != null && vv.width > 0 && vv.height > 0) {
    return {
      width: vv.width,
      height: vv.height,
      offsetX: vv.offsetLeft,
      offsetY: vv.offsetTop,
    };
  }
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    offsetX: 0,
    offsetY: 0,
  };
}

function readDirection(el: Element): "ltr" | "rtl" {
  const computed = window.getComputedStyle(el).direction;
  if (computed === "rtl") return "rtl";
  if (computed === "ltr") return "ltr";
  return el.closest("[dir]")?.getAttribute("dir") === "rtl" ? "rtl" : "ltr";
}

function writeVars(floating: HTMLElement, next: FloatingPositionResult): void {
  floating.style.setProperty("--rt-x", `${next.x}px`);
  floating.style.setProperty("--rt-y", `${next.y}px`);
  floating.style.setProperty("--rt-max-h", `${next.maxHeight}px`);
  floating.style.setProperty("--rt-max-w", `${next.maxWidth}px`);
  floating.style.setProperty("--rt-trigger-w", `${next.triggerWidth}px`);
  floating.style.setProperty("--rt-origin", next.transformOrigin);
  floating.dataset.resolvedPlacement = next.resolvedPlacement;
}

/**
 * Synchronizes viewport-clamped `--rt-x`, `--rt-y`, `--rt-max-h`, `--rt-max-w`,
 * `--rt-trigger-w`, and `--rt-origin` CSS custom properties onto a floating overlay element.
 */
export function useFloatingPosition({
  triggerRef,
  floatingRef,
  isOpen,
  placement = "bottom-start",
  offset = 4,
  viewportMargin = 8,
  matchTriggerWidth = false,
}: UseFloatingPositionOptions): void {
  useLayoutEffect(() => {
    if (!isOpen || typeof window === "undefined" || !triggerRef) return;
    const trigger = triggerRef.current;
    const floating = floatingRef.current;
    if (!trigger || !floating) return;

    const state = { cancelled: false, sequence: 0 };

    const applySync = (): void => {
      const dir = readDirection(trigger);
      const normalizedPlacement = normalizePlacement(placement, "bottom-start", dir);
      const triggerRect = trigger.getBoundingClientRect();
      const floatingRect = floating.getBoundingClientRect();
      const floatingWidth = floatingRect.width > 0 ? floatingRect.width : floating.offsetWidth;
      const floatingHeight = floatingRect.height > 0 ? floatingRect.height : floating.offsetHeight;
      const viewport = readViewport();

      const next = computeFloatingPosition({
        triggerRect,
        floatingSize: { width: floatingWidth, height: floatingHeight },
        viewport: { width: viewport.width, height: viewport.height },
        viewportOffset: { x: viewport.offsetX, y: viewport.offsetY },
        placement: normalizedPlacement,
        offset,
        viewportMargin,
        matchTriggerWidth,
        dir,
      });

      writeVars(floating, next);
    };

    const updateAsync = (): void => {
      if (state.cancelled) return;
      const mySeq = ++state.sequence;
      if (floating.offsetWidth === 0 && floating.offsetHeight === 0) {
        applySync();
        return;
      }

      const dir = readDirection(trigger);
      const normalizedPlacement = normalizePlacement(placement, "bottom-start", dir);
      const viewport = readViewport();
      let availableW = Math.max(120, viewport.width - viewportMargin * 2);
      let availableH = Math.max(96, viewport.height - viewportMargin * 2);

      void (async () => {
        const pos = await computePosition(trigger, floating, {
          strategy: "fixed",
          placement: normalizedPlacement as Placement,
          middleware: [
            offsetMiddleware(offset),
            flip({ padding: viewportMargin }),
            shift({ padding: viewportMargin }),
            size({
              padding: viewportMargin,
              apply: ({ availableWidth, availableHeight }) => {
                availableW = availableWidth;
                availableH = availableHeight;
              },
            }),
          ],
        });
        if (state.cancelled || mySeq !== state.sequence) return;
        if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return;
        const resolved = normalizePlacement(pos.placement, normalizedPlacement, "ltr");
        writeVars(floating, {
          x: Math.round(pos.x),
          y: Math.round(pos.y),
          maxHeight: Math.max(96, Math.round(availableH)),
          maxWidth: Math.max(120, Math.round(availableW)),
          triggerWidth: Math.round(trigger.getBoundingClientRect().width),
          resolvedPlacement: resolved,
          transformOrigin: originForPlacement(resolved, dir),
        });
      })();
    };

    applySync();
    const cleanupAutoUpdate = autoUpdate(trigger, floating, updateAsync, {
      ancestorScroll: true,
      ancestorResize: true,
      elementResize: true,
      layoutShift: true,
    });

    const handleToggle = (): void => {
      updateAsync();
    };

    floating.addEventListener("toggle", handleToggle);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", updateAsync);
    vv?.addEventListener("scroll", updateAsync);

    return () => {
      state.cancelled = true;
      cleanupAutoUpdate();
      floating.removeEventListener("toggle", handleToggle);
      vv?.removeEventListener("resize", updateAsync);
      vv?.removeEventListener("scroll", updateAsync);
    };
  }, [triggerRef, floatingRef, isOpen, placement, offset, viewportMargin, matchTriggerWidth]);
}
