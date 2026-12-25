import { forwardRef, type ComponentPropsWithoutRef, type RefAttributes } from "react";
import {
  Breadcrumb as AriaBreadcrumb,
  Breadcrumbs as AriaBreadcrumbs,
  Button as AriaButton,
  Disclosure as AriaDisclosure,
  DisclosureGroup as AriaDisclosureGroup,
  DisclosurePanel as AriaDisclosurePanel,
  Heading as AriaHeading,
  Keyboard as AriaKeyboard,
  Link as AriaLink,
  Separator as AriaSeparator,
  Text as AriaText,
  Toolbar as AriaToolbar,
  composeRenderProps,
  type BreadcrumbProps,
  type BreadcrumbsProps,
  type ButtonProps,
  type DisclosureGroupProps,
  type DisclosurePanelProps,
  type DisclosureProps,
  type HeadingProps,
  type LinkProps,
  type SeparatorProps,
  type TextProps,
  type ToolbarProps,
} from "react-aria-components";

import { cn } from "../lib/cn.js";

export interface SystemLinkProps extends LinkProps {
  title?: string;
  /** Commands/navigation are symbols; linked object names remain content. */
  isCommand?: boolean;
}

export const Link = forwardRef<HTMLAnchorElement, SystemLinkProps>(function LinkControl(
  { className, isCommand = false, ...props },
  ref,
) {
  return (
    <AriaLink
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("gp-link", isCommand && "label", value))}
    />
  );
});

// Keep the collection item type inferred, including function children and render overrides.
export function Breadcrumbs<T>({ className, ...props }: BreadcrumbsProps<T> & RefAttributes<HTMLOListElement>) {
  return <AriaBreadcrumbs {...props} className={cn("gp-breadcrumbs", className)} />;
}

export const Breadcrumb = forwardRef<HTMLLIElement, BreadcrumbProps>(function BreadcrumbControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaBreadcrumb
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("gp-breadcrumb", value))}
    />
  );
});

export const Disclosure = forwardRef<HTMLDivElement, DisclosureProps>(function DisclosureControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaDisclosure
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("gp-disclosure", value))}
    />
  );
});

export const DisclosureGroup = forwardRef<HTMLDivElement, DisclosureGroupProps>(function DisclosureGroupControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaDisclosureGroup
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("gp-disclosure-group", value))}
    />
  );
});

export const DisclosurePanel = forwardRef<HTMLDivElement, DisclosurePanelProps>(function DisclosurePanelControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaDisclosurePanel
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("gp-disclosure-panel", value))}
    />
  );
});

// RAC's button context connects disclosure, file, toast, and tooltip triggers.
// The app's native Button deliberately retains a different, native event API.
export const FieldButton = forwardRef<HTMLButtonElement, ButtonProps>(function FieldButtonControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaButton
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("label touch-target gp-field-trigger", value))}
    />
  );
});

export const Toolbar = forwardRef<HTMLDivElement, ToolbarProps>(function ToolbarControl({ className, ...props }, ref) {
  return (
    <AriaToolbar {...props} ref={ref} className={composeRenderProps(className, (value) => cn("gp-toolbar", value))} />
  );
});

export const Separator = forwardRef<HTMLElement, SeparatorProps>(function SeparatorControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaSeparator
      {...props}
      ref={ref}
      className={cn(
        "gp-toolbar-separator",
        props.orientation === "vertical" ? "gp-toolbar-separator-vertical" : "gp-toolbar-separator-horizontal",
        className,
      )}
    />
  );
});

export const Heading = forwardRef<HTMLHeadingElement, HeadingProps>(function HeadingControl(
  { className, ...props },
  ref,
) {
  return <AriaHeading {...props} ref={ref} className={cn("gp-heading", className)} />;
});

export const Text = forwardRef<HTMLElement, TextProps>(function TextControl({ className, ...props }, ref) {
  return <AriaText {...props} ref={ref} className={cn("gp-text", className)} />;
});

export const Keyboard: typeof AriaKeyboard = forwardRef<HTMLElement, ComponentPropsWithoutRef<typeof AriaKeyboard>>(
  function KeyboardControl({ className, ...props }, ref) {
    return <AriaKeyboard {...props} ref={ref} className={cn("gp-keyboard", className)} />;
  },
);
