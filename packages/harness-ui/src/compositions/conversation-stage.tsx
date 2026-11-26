import { useCallback, useRef, type MutableRefObject, type ReactNode, type Ref, type UIEventHandler } from "react";

import { cn } from "../lib/cn.js";
import { useTailAnchor } from "../positioning/tail-anchor.js";
import { SurfaceScope, type SurfaceValue } from "../theme/index.js";

/** Props for {@link ConversationStage}. */
export interface ConversationStageProps {
  readonly scrollRef?: Ref<HTMLElement>;
  readonly onScroll?: UIEventHandler<HTMLElement>;
  readonly ariaLabel?: string;
  readonly surface?: SurfaceValue;
  readonly className?: string;
  readonly children?: ReactNode;
  readonly composer?: ReactNode;
}

/** Main scrollable conversation tape hosting transcript beats, scroll anchor, and composer dock. */
export function ConversationStage({
  scrollRef,
  onScroll,
  ariaLabel = "Conversation",
  surface = "paper",
  className,
  children,
  composer,
}: ConversationStageProps) {
  const stageRef = useRef<HTMLElement | null>(null);
  const mergedRef = useCallback(
    (node: HTMLElement | null) => {
      stageRef.current = node;
      if (typeof scrollRef === "function") {
        scrollRef(node);
      } else if (scrollRef != null) {
        (scrollRef as MutableRefObject<HTMLElement | null>).current = node;
      }
    },
    [scrollRef],
  );
  useTailAnchor(stageRef);

  return (
    <SurfaceScope
      as="main"
      ref={mergedRef}
      onScroll={onScroll}
      surface={surface}
      aria-label={ariaLabel}
      className={cn("tape", className)}
    >
      {children}
      <div className="anchor" />
      {composer}
    </SurfaceScope>
  );
}
