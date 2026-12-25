import type { ReactNode } from "react";

import { cn } from "../lib/cn.js";
import { Button } from "../primitives/button.js";
import { DENSITY_BOUNDARY, SurfaceScope, type DensityValue, type SurfaceValue } from "../theme/index.js";
import { useVoice } from "../voice/index.js";

/** Mobile sidebar drawer toggle configuration for {@link WorkspaceBar}. */
export interface MobileNavToggle {
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly controls?: string;
  /** Accessible label when the navigation drawer is closed (pressing will open it). */
  readonly whenClosedAriaLabel?: string;
  /** Accessible label when the navigation drawer is open (pressing will close it). */
  readonly whenOpenAriaLabel?: string;
  /** Visible button text when the navigation drawer is closed. */
  readonly whenClosedLabel?: string;
  /** Visible button text when the navigation drawer is open. */
  readonly whenOpenLabel?: string;
  /** @deprecated Use `whenClosedAriaLabel`. */
  readonly openAriaLabel?: string;
  /** @deprecated Use `whenOpenAriaLabel`. */
  readonly closeAriaLabel?: string;
  /** @deprecated Use `whenOpenLabel`. */
  readonly openText?: string;
  /** @deprecated Use `whenClosedLabel`. */
  readonly closeText?: string;
}

/** Props for {@link WorkspaceBar}. */
export interface WorkspaceBarProps {
  readonly surface?: SurfaceValue;
  readonly density?: DensityValue;
  readonly leadingAction?: ReactNode;
  readonly mobileNavToggle?: MobileNavToggle;
  readonly className?: string;
  readonly children?: ReactNode;
}

/** Bottom or top workspace strip holding settings trigger, mobile nav toggle, and project tabs. */
export function WorkspaceBar({
  surface = "soft",
  density,
  leadingAction,
  mobileNavToggle,
  className,
  children,
}: WorkspaceBarProps) {
  const voice = useVoice();
  const controlsId = mobileNavToggle?.controls ?? "navigation-rail";
  const whenClosedAria =
    mobileNavToggle?.whenClosedAriaLabel ?? mobileNavToggle?.openAriaLabel ?? voice.workspace.openSidebarLabel;
  const whenOpenAria =
    mobileNavToggle?.whenOpenAriaLabel ?? mobileNavToggle?.closeAriaLabel ?? voice.workspace.closeSidebarLabel;
  const whenOpenLabel = mobileNavToggle?.whenOpenLabel ?? mobileNavToggle?.openText ?? voice.common.close;
  const whenClosedLabel = mobileNavToggle?.whenClosedLabel ?? mobileNavToggle?.closeText ?? voice.workspace.browseLabel;
  return (
    <SurfaceScope
      as="div"
      surface={surface}
      data-density={density}
      className={cn(density != null && DENSITY_BOUNDARY, "project-strip", className)}
    >
      {leadingAction}
      {mobileNavToggle == null ? null : (
        <Button
          variant="ghost"
          className="workspace-nav-toggle"
          aria-label={mobileNavToggle.open ? whenOpenAria : whenClosedAria}
          aria-controls={controlsId}
          aria-expanded={mobileNavToggle.open}
          onClick={mobileNavToggle.onToggle}
        >
          {mobileNavToggle.open ? whenOpenLabel : whenClosedLabel}
        </Button>
      )}
      {children}
    </SurfaceScope>
  );
}
