import { useLayoutEffect, type RefObject } from "react";

export interface LaneSlotInput {
  readonly id: string;
  readonly startTop: number;
  readonly naturalHeight: number;
  /** Optional bottom boundary relative to pane top used for sticky glide room or model span foot. */
  readonly spanBottom?: number;
  /** Preferred placement within `[startTop, spanBottom]`: sticky-top (`"start"`) or sticky-bottom (`"end"`). */
  readonly align?: "start" | "end";
  /** Optional gap separating adjacent notes below the current slot. */
  readonly gap?: number;
  /**
   * When true, `naturalHeight` is the slot's base (minimum) height used for
   * collision placement, while the slot's content may expand into the remaining
   * corridor down to `min(spanBottom, next.top - gap, limitBottom)`.
   */
  readonly elastic?: boolean;
}

export interface LaneSlotOutput {
  readonly id: string;
  readonly top: number;
  readonly height: number;
  /** Available vertical corridor height for elastic slots (omitted for non-elastic slots). */
  readonly contentMax?: number;
}

/**
 * Pure vertical constraint solver for margin annotation panes (Safari 18.7+).
 * Ensures subsequent slots never overlap prior notes while giving each slot its
 * sticky travel range down to `spanBottom` when available. When `limitBottom`
 * (the pane's own height) is given and the notes fit inside it, a backward pass
 * pulls an over-pushed tail back up so the lane never outgrows the transcript.
 */
export function solveLaneSlots(
  slots: readonly LaneSlotInput[],
  defaultGap = 8,
  limitBottom?: number,
): LaneSlotOutput[] {
  let cursor = 0;
  const placed: {
    readonly id: string;
    top: number;
    readonly naturalHeight: number;
    readonly gap: number;
    readonly rawBottom: number;
    readonly elastic: boolean;
  }[] = [];

  for (const slot of slots) {
    const gap = slot.gap ?? defaultGap;
    const prev = placed.at(-1);
    let preferredTop = slot.startTop;
    if (slot.align === "end" && slot.spanBottom != null && prev != null) {
      preferredTop = Math.max(slot.startTop, Math.min(prev.rawBottom + prev.gap, slot.spanBottom - slot.naturalHeight));
    }
    const top = Math.max(0, preferredTop, cursor);
    const rawBottom =
      slot.spanBottom != null ? Math.max(top + slot.naturalHeight, slot.spanBottom) : top + slot.naturalHeight;

    placed.push({
      id: slot.id,
      top,
      naturalHeight: slot.naturalHeight,
      gap,
      rawBottom,
      elastic: Boolean(slot.elastic),
    });

    cursor = top + slot.naturalHeight + gap;
  }

  /* Forward placement only pushes down, so a dense run of notes can drift past
     the transcript's end and stretch the page. When the whole lane fits inside
     the pane, walk back from the foot and pull each over-low note up into the
     room above it, keeping order and gaps. Notes may drift above their beat;
     they never overlap and never leave the pane. If the notes cannot fit at
     all, keep the forward placement rather than stacking them on top of each
     other. */
  if (limitBottom != null && Number.isFinite(limitBottom) && limitBottom > 0 && placed.length > 0) {
    let needed = 0;
    for (let i = 0; i < placed.length; i += 1) {
      needed += placed[i]!.naturalHeight;
      if (i < placed.length - 1) needed += placed[i]!.gap;
    }
    if (needed <= limitBottom) {
      let nextTop: number | null = null;
      for (let i = placed.length - 1; i >= 0; i -= 1) {
        const entry = placed[i]!;
        /* entry.gap is the gap this slot keeps below itself, i.e. between it
           and the next slot; the foot slot bounds against the pane directly. */
        const bound = nextTop == null ? limitBottom : nextTop - entry.gap;
        const maxTop = Math.max(0, bound - entry.naturalHeight);
        if (entry.top > maxTop) entry.top = maxTop;
        nextTop = entry.top;
      }
    }
  }

  const paneFoot = limitBottom != null && Number.isFinite(limitBottom) && limitBottom > 0 ? limitBottom : Infinity;
  return placed.map((entry, index) => {
    const next = placed.at(index + 1);
    /* The slot box itself must not outgrow the pane either, or its overflow
       would still stretch the scroll range past the transcript's end. */
    const foot = Math.min(entry.rawBottom, paneFoot, next != null ? next.top - entry.gap : Infinity);
    const height = Math.round(Math.max(entry.naturalHeight, foot - entry.top));
    return {
      id: entry.id,
      top: Math.round(entry.top),
      height,
      ...(entry.elastic ? { contentMax: height } : {}),
    };
  });
}

export interface UseLaneLayoutOptions {
  readonly timelineRef: RefObject<HTMLElement | null>;
  readonly enabled?: boolean;
  /** CSS dependency key that triggers re-measurement when beats or notes change. */
  readonly version?: number | string;
}

const BASE_CONTENT_LINES = 9;
const DEFAULT_LINE_HEIGHT_PX = 20;
const BOTTOM_AIR_PX = 12;

interface ElasticMeasurement {
  readonly noteEl: HTMLElement | null;
  readonly stickyTop: number;
  readonly lh: number;
  readonly tailHeight: number;
  readonly baseContentMax: number;
  readonly baseHeight: number;
}

function measureElasticSlot(slot: HTMLElement, noteEl: HTMLElement | null, noteHeight: number): ElasticMeasurement {
  const contentEl = slot.querySelector<HTMLElement>(".auxiliary-content");
  const tailEl = contentEl?.firstElementChild instanceof HTMLElement ? contentEl.firstElementChild : null;
  const contentStyle = contentEl ? getComputedStyle(contentEl) : null;
  const parsedStickyTop = noteEl ? Number.parseFloat(getComputedStyle(noteEl).top) : NaN;
  const stickyTop = Number.isFinite(parsedStickyTop) && parsedStickyTop >= 0 ? parsedStickyTop : 16;
  const parsedLh = contentStyle ? Number.parseFloat(contentStyle.lineHeight) : NaN;
  const parsedFs = contentStyle ? Number.parseFloat(contentStyle.fontSize) : NaN;
  const lh =
    Number.isFinite(parsedLh) && parsedLh > 0
      ? parsedLh
      : Number.isFinite(parsedFs) && parsedFs > 0
        ? parsedFs * 1.45
        : DEFAULT_LINE_HEIGHT_PX;
  const baseContentMax = BASE_CONTENT_LINES * lh;
  const tailHeight = tailEl ? Math.max(tailEl.offsetHeight, tailEl.getBoundingClientRect().height) : noteHeight;
  const baseHeight = tailHeight > baseContentMax ? baseContentMax + lh : tailHeight;
  return { noteEl, stickyTop, lh, tailHeight, baseContentMax, baseHeight };
}

/**
 * Measures beat bodies inside `.timeline-main` and positions `.annotation-slot` items inside
 * `.side-pane`s via `--rt-slot-top` and `--rt-slot-height` without CSS Anchor Positioning.
 */
export function useLaneLayout({ timelineRef, enabled = true, version }: UseLaneLayoutOptions): void {
  useLayoutEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const timeline = timelineRef.current;
    if (!timeline) return;

    /* Folded: the pane is `display: contents` and its slots are rows of the
       timeline grid. Each progress title holds to the top of the tape until the
       next title, so its slot must reach that far: write the span as the slot's
       height and hand the excess back as a negative bottom margin, so the row
       stays exactly as tall as the note. */
    const layoutFold = (pane: HTMLElement): void => {
      const timelineRect = timeline.getBoundingClientRect();
      const slots = [...pane.querySelectorAll<HTMLElement>('.annotation-slot[data-kind="progress"]')];
      const tops = slots.map((slot) => slot.getBoundingClientRect().top - timelineRect.top);
      const heights = slots.map((slot) => {
        const note = slot.firstElementChild;
        return note instanceof HTMLElement ? note.offsetHeight : 0;
      });
      for (const [index, slot] of slots.entries()) {
        const top = tops[index]!;
        const end = tops[index + 1] ?? timelineRect.height;
        const natural = heights[index]!;
        const span = Math.max(natural, Math.round(end - top));
        slot.style.setProperty("--rt-fold-span", `${span}px`);
        slot.style.setProperty("--rt-fold-pull", `${natural - span}px`);
      }
    };

    const layoutPane = (pane: HTMLElement): void => {
      if (getComputedStyle(pane).display === "contents") {
        if (timeline.style.minBlockSize !== "") timeline.style.minBlockSize = "";
        layoutFold(pane);
        return;
      }
      const paneRect = pane.getBoundingClientRect();
      const beatBodies = new Map<number, DOMRect>();
      for (const beat of timeline.querySelectorAll<HTMLElement>(".beat[data-beat-row]")) {
        const row = Number(beat.dataset.beatRow);
        if (Number.isFinite(row)) {
          const target = beat.querySelector<HTMLElement>(".beat-body") ?? beat;
          beatBodies.set(row, target.getBoundingClientRect());
        }
      }

      const notesList = pane.querySelector(".side-notes");
      const rawGap = notesList instanceof HTMLElement ? getComputedStyle(notesList).rowGap : "";
      const parsedGap = Number.parseFloat(rawGap);
      const defaultGap = Number.isFinite(parsedGap) ? parsedGap : 24;

      const tape = timeline.closest<HTMLElement>(".tape");
      const transcript = timeline.closest<HTMLElement>(".transcript");
      const composer = tape?.querySelector<HTMLElement>(".composer");
      const composerHeight = composer && !composer.hidden ? composer.offsetHeight : 0;
      const docBottom = transcript
        ? transcript.getBoundingClientRect().bottom - paneRect.top + composerHeight - BOTTOM_AIR_PX
        : paneRect.height + composerHeight - (composerHeight > 0 ? BOTTOM_AIR_PX : 0);
      const footerLimit = Math.max(paneRect.height, docBottom);

      const inputs: LaneSlotInput[] = [];
      const slotMap = new Map<string, HTMLElement>();
      const elasticMap = new Map<string, ElasticMeasurement>();
      let hasElastic = false;

      let slotIndex = 0;
      for (const slot of pane.querySelectorAll<HTMLElement>(".annotation-slot")) {
        const startRow = Number(slot.dataset.beatRow);
        const startRect = Number.isFinite(startRow) ? beatBodies.get(startRow) : undefined;
        const startTop = startRect ? startRect.top - paneRect.top : 0;

        const noteEl = slot.firstElementChild instanceof HTMLElement ? slot.firstElementChild : null;
        const noteHeight = noteEl
          ? Math.max(noteEl.offsetHeight, noteEl.getBoundingClientRect().height)
          : slot.offsetHeight;

        const elastic = Object.hasOwn(slot.dataset, "elastic");
        if (elastic) hasElastic = true;

        const id = String(slotIndex);
        slotIndex += 1;
        slotMap.set(id, slot);

        let naturalHeight = noteHeight;
        if (elastic) {
          const measurement = measureElasticSlot(slot, noteEl, noteHeight);
          elasticMap.set(id, measurement);
          naturalHeight = measurement.baseHeight;
        }

        const isModelSlot = slot.classList.contains("model-slot");
        const lastRow = Number(slot.dataset.modelLastRow);
        const endRow = Number(slot.dataset.endRow);

        let spanBottom: number | undefined;
        if (isModelSlot && Number.isFinite(lastRow)) {
          const lastRect = beatBodies.get(lastRow);
          if (lastRect) {
            spanBottom = lastRect.bottom - paneRect.top;
          }
        } else if (Number.isFinite(endRow)) {
          const endRect = beatBodies.get(endRow);
          if (endRect) {
            spanBottom = endRect.top - paneRect.top;
          }
        } else if (elastic && footerLimit > 0) {
          spanBottom = footerLimit;
        } else if (paneRect.height > 0) {
          spanBottom = paneRect.height;
        }

        inputs.push({
          id,
          startTop,
          naturalHeight,
          spanBottom,
          align: isModelSlot ? "end" : "start",
          elastic,
        });
      }

      const solved = solveLaneSlots(inputs, defaultGap, hasElastic ? footerLimit : paneRect.height);
      const mainEl = timeline.querySelector<HTMLElement>(".timeline-main");
      const mainHeight = mainEl ? mainEl.getBoundingClientRect().height : 0;
      const tailSlack = transcript
        ? transcript.getBoundingClientRect().bottom - paneRect.bottom + composerHeight - BOTTOM_AIR_PX
        : composerHeight - (composerHeight > 0 ? BOTTOM_AIR_PX : 0);
      let maxSlotBottom = 0;
      for (const item of solved) {
        const end = item.top + item.height;
        if (end > maxSlotBottom) maxSlotBottom = end;
      }
      const nextMinBlock =
        maxSlotBottom > mainHeight + Math.max(0, tailSlack)
          ? `${Math.ceil(maxSlotBottom - Math.max(0, tailSlack))}px`
          : "";
      if (timeline.style.minBlockSize !== nextMinBlock) {
        timeline.style.minBlockSize = nextMinBlock;
      }
      const scrollportHeight =
        tape && tape.clientHeight > 0 ? tape.clientHeight : window.innerHeight > 0 ? window.innerHeight : Infinity;

      for (const item of solved) {
        const slot = slotMap.get(item.id);
        if (!slot) continue;
        const nextTop = `${item.top}px`;
        if (slot.style.getPropertyValue("--rt-slot-top") !== nextTop) {
          slot.style.setProperty("--rt-slot-top", nextTop);
        }
        const nextHeight = `${item.height}px`;
        if (slot.style.getPropertyValue("--rt-slot-height") !== nextHeight) {
          slot.style.setProperty("--rt-slot-height", nextHeight);
        }
        if (item.contentMax != null) {
          const meta = elasticMap.get(item.id);
          if (meta) {
            const viewportCap = Number.isFinite(scrollportHeight)
              ? Math.max(meta.baseContentMax, scrollportHeight - meta.stickyTop - BOTTOM_AIR_PX)
              : Infinity;
            const corridor = Math.min(item.contentMax, viewportCap);
            const clipped = meta.tailHeight > corridor + 1;
            const targetContentMax = Math.round(clipped ? Math.max(meta.baseContentMax, corridor - meta.lh) : corridor);
            const nextVal = `${targetContentMax}px`;
            if (slot.style.getPropertyValue("--rt-slot-content-max") !== nextVal) {
              slot.style.setProperty("--rt-slot-content-max", nextVal);
            }
          }
        }
      }
    };

    const apply = (): void => {
      for (const pane of timeline.querySelectorAll<HTMLElement>(".side-pane")) {
        layoutPane(pane);
      }
    };

    let frameId: number | null = null;
    const schedule = (): void => {
      if (frameId != null) return;
      frameId = window.requestAnimationFrame(() => {
        frameId = null;
        apply();
      });
    };

    apply();

    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    observer?.observe(timeline);
    const tapeEl = timeline.closest<HTMLElement>(".tape");
    if (tapeEl) observer?.observe(tapeEl);
    const main = timeline.querySelector<HTMLElement>(".timeline-main");
    if (main) observer?.observe(main);
    const observeNotes = (): void => {
      for (const slot of timeline.querySelectorAll<HTMLElement>(".annotation-slot > *")) {
        observer?.observe(slot);
      }
    };
    observeNotes();

    /* A slot's note can be replaced without the slot count changing (a stream
       switching shape, a re-rendered annotation). Watch the note lists so a new
       note is measured and observed instead of keeping its predecessor's size. */
    const mutations =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            observeNotes();
            schedule();
          })
        : null;
    for (const list of timeline.querySelectorAll<HTMLElement>(".side-notes")) {
      mutations?.observe(list, { childList: true, subtree: true });
    }

    window.addEventListener("resize", schedule);

    return () => {
      if (frameId != null) window.cancelAnimationFrame(frameId);
      observer?.disconnect();
      mutations?.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [timelineRef, enabled, version]);
}
