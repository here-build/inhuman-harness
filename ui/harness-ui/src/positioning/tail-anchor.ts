import { useEffect, type RefObject } from "react";

const TAIL_SNAP_EPSILON_PX = 8;

/** Returns whether the browser natively supports CSS `overflow-anchor: auto`. */
export function supportsOverflowAnchor(): boolean {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("overflow-anchor", "auto");
}

/**
 * Safari 18.7+ tail-anchoring fallback for scroll containers that rely on CSS
 * `overflow-anchor: auto`. Follows growth at the bottom without disturbing manual scroll-up.
 */
export function useTailAnchor(ref: RefObject<HTMLElement | null>, enabled = true): void {
  useEffect(() => {
    if (!enabled || typeof window === "undefined" || supportsOverflowAnchor()) return;
    const el = ref.current;
    if (el == null) return;

    let atTail = el.scrollHeight - el.clientHeight - el.scrollTop <= TAIL_SNAP_EPSILON_PX;
    let lastScrollHeight = el.scrollHeight;
    let frameId: number | null = null;

    const onScroll = () => {
      const gap = el.scrollHeight - el.clientHeight - el.scrollTop;
      atTail = gap <= TAIL_SNAP_EPSILON_PX;
      lastScrollHeight = el.scrollHeight;
    };

    const snapIfAtTail = () => {
      const prevGap = lastScrollHeight - el.clientHeight - el.scrollTop;
      if (prevGap > TAIL_SNAP_EPSILON_PX) {
        atTail = false;
        lastScrollHeight = el.scrollHeight;
        return;
      }
      if (atTail && el.scrollHeight > lastScrollHeight) {
        el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
      }
      lastScrollHeight = el.scrollHeight;
    };

    const schedule = () => {
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        snapIfAtTail();
      });
    };

    const observeFirstContent = (observer: ResizeObserver) => {
      for (const child of el.children) {
        if (!child.classList.contains("anchor") && !child.classList.contains("composer")) {
          observer.observe(child);
        }
      }
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    const resizeObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            schedule();
          })
        : null;
    if (resizeObserver != null) {
      resizeObserver.observe(el);
      observeFirstContent(resizeObserver);
    }

    const mutationObserver =
      typeof MutationObserver === "function"
        ? new MutationObserver((records) => {
            if (
              resizeObserver != null &&
              records.some((record) => record.type === "childList" && record.target === el)
            ) {
              observeFirstContent(resizeObserver);
            }
            schedule();
          })
        : null;
    mutationObserver?.observe(el, { childList: true, subtree: true, characterData: true });

    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      el.removeEventListener("scroll", onScroll);
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [ref, enabled]);
}
