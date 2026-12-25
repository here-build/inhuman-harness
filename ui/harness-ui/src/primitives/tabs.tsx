import { forwardRef } from "react";
import {
  Tab as AriaTab,
  TabList as AriaTabList,
  TabPanel as AriaTabPanel,
  Tabs as AriaTabs,
  composeRenderProps,
  type TabListProps,
  type TabPanelProps,
  type TabProps,
  type TabsProps,
} from "react-aria-components";

import { cn } from "../lib/cn.js";

export const Tabs = forwardRef<HTMLDivElement, TabsProps>(function TabsControl({ className, ...props }, ref) {
  return (
    <AriaTabs
      {...props}
      ref={ref}
      data-ui="tabs"
      className={composeRenderProps(className, (value) => cn("gp-tabs", value))}
    />
  );
});

export const TabList = forwardRef<HTMLDivElement, TabListProps<object>>(function TabListControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaTabList
      {...props}
      ref={ref}
      data-ui="tab-list"
      className={composeRenderProps(className, (value) => cn(value))}
    />
  );
});

export const Tab = forwardRef<HTMLDivElement, TabProps>(function TabControl({ className, ...props }, ref) {
  return (
    <AriaTab
      {...props}
      ref={ref}
      data-ui="tab"
      className={composeRenderProps(className, (value) => cn("label touch-target gp-tab", value))}
    />
  );
});

export const TabPanel = forwardRef<HTMLDivElement, TabPanelProps>(function TabPanelControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaTabPanel
      {...props}
      ref={ref}
      data-ui="tab-panel"
      className={composeRenderProps(className, (value) => cn("gp-tab-panel", value))}
    />
  );
});
