import { forwardRef, type RefAttributes } from "react";
import {
  NavigationTree as AriaNavigationTree,
  NavigationTreeHeader as AriaNavigationTreeHeader,
  NavigationTreeItem as AriaNavigationTreeItem,
  NavigationTreeItemContent as AriaNavigationTreeItemContent,
  NavigationTreeSection as AriaNavigationTreeSection,
  Token as AriaToken,
  TokenField as AriaTokenField,
  TokenFieldValue,
  TokenInput as AriaTokenInput,
  composeRenderProps,
  type NavigationTreeHeaderProps,
  type NavigationTreeItemContentProps,
  type NavigationTreeItemProps,
  type NavigationTreeProps,
  type NavigationTreeSectionProps,
  type TokenFieldProps,
  type TokenInputProps,
  type TokenProps,
} from "react-aria-components";

import { cn } from "../lib/cn.js";

// These utilities have no visual surface. Virtualizer delegates appearance to its
// child collection; see the styled, bounded ListBox in the advanced stories.
export {
  Focusable,
  GridLayout,
  I18nProvider,
  Layout,
  LayoutInfo,
  ListLayout,
  Point,
  Pressable,
  Rect,
  RouterProvider,
  Size,
  TableLayout,
  TokenFieldValue,
  Virtualizer,
  VisuallyHidden,
  WaterfallLayout,
  useAsyncList,
  useFilter,
  useListData,
  useTreeData,
  type GridLayoutOptions,
  type ListLayoutOptions,
  type NavigationTreeHeaderProps,
  type NavigationTreeItemContentProps,
  type NavigationTreeItemProps,
  type NavigationTreeProps,
  type NavigationTreeSectionProps,
  type TableLayoutProps,
  type TokenFieldProps,
  type TokenInputProps,
  type TokenProps,
  type VirtualizerProps,
  type WaterfallLayoutOptions,
} from "react-aria-components";

const focusClassName = "gp-focus-inset";

// React 19 ref props retain RAC's generic value/collection inference without
// narrowing it to object through forwardRef.
export function TokenField<T extends TokenFieldValue = TokenFieldValue>({
  className,
  ...props
}: TokenFieldProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaTokenField {...props} className={composeRenderProps(className, (value) => cn("gp-token-field", value))} />
  );
}

export function TokenInput<T extends TokenFieldValue = TokenFieldValue>({
  className,
  ...props
}: TokenInputProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaTokenInput
      {...props}
      className={composeRenderProps(className, (value) => cn("gp-token-input", focusClassName, value))}
    />
  );
}

export const Token = forwardRef<HTMLSpanElement, TokenProps>(function TokenControl({ className, ...props }, ref) {
  return <AriaToken {...props} ref={ref} className={composeRenderProps(className, (value) => cn("gp-token", value))} />;
});

export function NavigationTree<T>({ className, ...props }: NavigationTreeProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaNavigationTree
      {...props}
      className={composeRenderProps(className, (value) => cn("gp-navigation-tree", focusClassName, value))}
    />
  );
}

export function NavigationTreeItem<T extends object>({
  className,
  ...props
}: NavigationTreeItemProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaNavigationTreeItem
      {...props}
      className={composeRenderProps(className, (value) => cn("gp-navigation-tree-item", focusClassName, value))}
    />
  );
}

// RAC owns the gridcell and link context. A presentation-only inner wrapper
// preserves both static children and the complete state render prop.
export function NavigationTreeItemContent({ children }: NavigationTreeItemContentProps) {
  return (
    <AriaNavigationTreeItemContent>
      {(state) => (
        <div className="gp-navigation-tree-item-content">
          {typeof children === "function" ? children(state) : children}
        </div>
      )}
    </AriaNavigationTreeItemContent>
  );
}

export function NavigationTreeSection<T extends object>({ className, ...props }: NavigationTreeSectionProps<T>) {
  return <AriaNavigationTreeSection {...props} className={cn("gp-navigation-tree-section", className)} />;
}

export function NavigationTreeHeader({ className, ...props }: NavigationTreeHeaderProps) {
  return <AriaNavigationTreeHeader {...props} className={cn("gp-navigation-tree-header", className)} />;
}

// SharedElementTransition, PreviewTrigger, and Sheet are intentionally not
// promoted as styled production components here. The installed experimental
// APIs need separate transition, overlay, and anchor-semantics validation.
