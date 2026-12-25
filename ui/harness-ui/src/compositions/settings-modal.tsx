import { useId, type ReactNode } from "react";

import { SettingsNav, SettingsSectionHeader, type SettingsNavItem } from "../blocks/settings-blocks.js";
import { cn } from "../lib/cn.js";
import { ModalDialog } from "../primitives/index.js";

/** Props for {@link SettingsModal}. */
export interface SettingsModalProps {
  readonly items: readonly SettingsNavItem[];
  readonly activeId: string;
  readonly onSelect: (id: string) => void;
  readonly onDismiss: () => void;
  readonly onBodyScroll?: () => void;
  readonly navAriaLabel?: string;
  readonly closeLabel?: string;
  readonly footer?: ReactNode;
  readonly className?: string;
  readonly children?: ReactNode;
}

/** White-label modal settings shell composing section navigation and scrollable panel body. */
export function SettingsModal({
  items,
  activeId,
  onSelect,
  onDismiss,
  onBodyScroll,
  navAriaLabel,
  closeLabel,
  footer,
  className,
  children,
}: SettingsModalProps) {
  const titleId = useId();
  const title = items.find((item) => item.id === activeId)?.label;
  return (
    <ModalDialog
      isOpen
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      className={cn("settings-dialog", className)}
      aria-labelledby={titleId}
    >
      <div className="settings-layout">
        <div className="settings-nav-column">
          <SettingsNav items={items} activeId={activeId} ariaLabel={navAriaLabel} onSelect={onSelect} />
          {footer != null ? <div className="settings-nav-footer">{footer}</div> : null}
        </div>
        <div className="settings-body" onScroll={onBodyScroll}>
          <SettingsSectionHeader titleId={titleId} title={title} closeLabel={closeLabel} onClose={onDismiss} />
          {children}
        </div>
      </div>
    </ModalDialog>
  );
}
