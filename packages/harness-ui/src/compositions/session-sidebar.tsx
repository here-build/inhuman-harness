import type { ReactNode } from "react";

import { cn } from "../lib/cn.js";
import { DENSITY_BOUNDARY, SurfaceScope, type DensityValue, type SurfaceValue } from "../theme/index.js";
import { useVoice } from "../voice/index.js";

/** Props for {@link SessionSidebar}. */
export interface SessionSidebarProps {
  readonly id?: string;
  readonly ariaLabel?: string;
  readonly open?: boolean;
  readonly brand?: ReactNode;
  readonly headerAction?: ReactNode;
  readonly surface?: SurfaceValue;
  readonly density?: DensityValue;
  readonly className?: string;
  readonly children?: ReactNode;
}

/** Collapsible navigation rail wrapping workspace brand header, machine link, and session/bot index. */
export function SessionSidebar({
  id = "navigation-rail",
  ariaLabel,
  open = false,
  brand,
  headerAction,
  surface = "soft",
  density,
  className,
  children,
}: SessionSidebarProps) {
  const voice = useVoice();
  return (
    <SurfaceScope
      as="aside"
      surface={surface}
      id={id}
      aria-label={ariaLabel ?? voice.workspace.sessionsLabel}
      data-density={density}
      data-open={open || undefined}
      className={cn("rail", density != null && DENSITY_BOUNDARY, className)}
    >
      {typeof brand === "string" ? <h1 className="rail-brand">{brand}</h1> : brand}
      {headerAction}
      <div className="rail-body">{children}</div>
    </SurfaceScope>
  );
}
