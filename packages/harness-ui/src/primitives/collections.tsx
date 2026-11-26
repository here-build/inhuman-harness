import type { RefAttributes } from "react";
import {
  Cell as AriaCell,
  Column as AriaColumn,
  DropIndicator as AriaDropIndicator,
  GridList as AriaGridList,
  GridListItem as AriaGridListItem,
  Header as AriaHeader,
  ListBox as AriaListBox,
  ListBoxItem as AriaListBoxItem,
  ListBoxSection as AriaSection,
  Row as AriaRow,
  SelectionIndicator as AriaSelectionIndicator,
  Separator as AriaSeparator,
  Table as AriaTable,
  TableBody as AriaTableBody,
  TableHeader as AriaTableHeader,
  Tag as AriaTag,
  TagGroup as AriaTagGroup,
  TagList as AriaTagList,
  Tree as AriaTree,
  TreeItem as AriaTreeItem,
  TreeItemContent as AriaTreeItemContent,
  composeRenderProps,
  type CellProps,
  type ColumnProps,
  type DropIndicatorProps,
  type GridListItemProps,
  type GridListProps,
  type HeaderProps,
  type ListBoxItemProps,
  type ListBoxProps,
  type ListBoxSectionProps as SectionProps,
  type RowProps,
  type SelectionIndicatorProps,
  type SeparatorProps,
  type TableBodyProps,
  type TableHeaderProps,
  type TableProps,
  type TagGroupProps,
  type TagListProps,
  type TagProps,
  type TreeItemContentProps as AriaTreeItemContentProps,
  type TreeItemContentRenderProps,
  type TreeItemProps,
  type TreeProps,
} from "react-aria-components";

import { cn } from "../lib/cn.js";

export { Collection, SharedElementTransition, useDragAndDrop } from "react-aria-components";
export type { DragAndDropHooks, DragAndDropOptions, Key, Selection, SortDescriptor } from "react-aria-components";

const focus = "gp-focus-inset";
const collection = "gp-collection";
const item = "gp-collection-item";

// React 19 ref props keep each collection's item type inferred without a forwardRef cast.
export function ListBox<T>({ className, ...props }: ListBoxProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaListBox
      {...props}
      className={composeRenderProps(className, (value) => cn(collection, focus, "gp-collection-scroll", value))}
    />
  );
}

export function ListBoxItem<T = object>({ className, ...props }: ListBoxItemProps<T> & RefAttributes<HTMLDivElement>) {
  return <AriaListBoxItem {...props} className={composeRenderProps(className, (value) => cn(item, focus, value))} />;
}

export function Section<T>({ className, ...props }: SectionProps<T> & RefAttributes<HTMLElement>) {
  return <AriaSection {...props} className={cn("gp-section", className)} />;
}

export function Header({ className, ...props }: HeaderProps & RefAttributes<HTMLElement>) {
  return <AriaHeader {...props} className={cn("gp-section-header", className)} />;
}

export function Separator({ className, ...props }: SeparatorProps & RefAttributes<HTMLElement>) {
  return <AriaSeparator {...props} className={cn("gp-separator", className)} />;
}

export function GridList<T>({ className, ...props }: GridListProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaGridList
      {...props}
      className={composeRenderProps(className, (value) => cn(collection, focus, "gp-collection-scroll", value))}
    />
  );
}

export function GridListItem<T = object>({
  className,
  ...props
}: GridListItemProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaGridListItem
      {...props}
      className={composeRenderProps(className, (value) => cn(item, focus, "gp-grid-list-item", value))}
    />
  );
}

export function Table({ className, ...props }: TableProps & RefAttributes<HTMLDivElement | HTMLTableElement>) {
  return (
    <AriaTable
      {...props}
      className={composeRenderProps(className, (value) => cn(collection, focus, "gp-table", value))}
    />
  );
}

export function TableHeader<T>({
  className,
  ...props
}: TableHeaderProps<T> & RefAttributes<HTMLDivElement | HTMLTableSectionElement>) {
  return <AriaTableHeader {...props} className={cn("gp-table-header", className)} />;
}

export function TableBody<T>({
  className,
  ...props
}: TableBodyProps<T> & RefAttributes<HTMLDivElement | HTMLTableSectionElement>) {
  return <AriaTableBody {...props} className={composeRenderProps(className, (value) => cn("gp-table-body", value))} />;
}

export function Column({
  className,
  children,
  ...props
}: ColumnProps & RefAttributes<HTMLDivElement | HTMLTableCellElement>) {
  return (
    <AriaColumn {...props} className={composeRenderProps(className, (value) => cn(focus, "gp-table-column", value))}>
      {composeRenderProps(children, (content, { allowsSorting, sortDirection }) => (
        <>
          {content}
          {allowsSorting && (
            <span aria-hidden="true" className="gp-sort-indicator">
              {sortDirection === "ascending" ? "↑" : sortDirection === "descending" ? "↓" : "↕"}
            </span>
          )}
        </>
      ))}
    </AriaColumn>
  );
}

export function Row<T>({ className, ...props }: RowProps<T> & RefAttributes<HTMLDivElement | HTMLTableRowElement>) {
  return <AriaRow {...props} className={composeRenderProps(className, (value) => cn(focus, "gp-table-row", value))} />;
}

export function Cell({ className, ...props }: CellProps & RefAttributes<HTMLDivElement | HTMLTableCellElement>) {
  return (
    <AriaCell {...props} className={composeRenderProps(className, (value) => cn(focus, "gp-table-cell", value))} />
  );
}

export function Tree<T>({ className, ...props }: TreeProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaTree
      {...props}
      className={composeRenderProps(className, (value) => cn(collection, focus, "gp-collection-scroll", value))}
    />
  );
}

export function TreeItem<T = object>({ className, ...props }: TreeItemProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaTreeItem
      {...props}
      className={composeRenderProps(className, (value) => cn(item, focus, "gp-tree-item", value))}
    />
  );
}

export interface TreeItemContentProps extends AriaTreeItemContentProps {
  className?: string | ((values: TreeItemContentRenderProps) => string);
}

// RAC's content node has no DOM of its own. Put layout and the ref on its visible content.
export function TreeItemContent({ children, className, ref }: TreeItemContentProps & RefAttributes<HTMLDivElement>) {
  return (
    <AriaTreeItemContent>
      {(values) => (
        <div
          ref={ref}
          className={cn("gp-tree-item-content", typeof className === "function" ? className(values) : className)}
        >
          {typeof children === "function" ? children(values) : children}
        </div>
      )}
    </AriaTreeItemContent>
  );
}

export function TagGroup({ className, ...props }: TagGroupProps & RefAttributes<HTMLDivElement>) {
  return <AriaTagGroup {...props} className={cn("gp-tag-group", className)} />;
}

export function TagList<T>({ className, ...props }: TagListProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaTagList {...props} className={composeRenderProps(className, (value) => cn(focus, "gp-tag-list", value))} />
  );
}

export function Tag({ className, ...props }: TagProps & RefAttributes<HTMLDivElement>) {
  return <AriaTag {...props} className={composeRenderProps(className, (value) => cn(item, focus, "gp-tag", value))} />;
}

export function SelectionIndicator({ className, ...props }: SelectionIndicatorProps & RefAttributes<HTMLDivElement>) {
  return (
    <AriaSelectionIndicator
      {...props}
      className={composeRenderProps(className, (value) => cn("gp-selection-indicator", value))}
    />
  );
}

export function DropIndicator({ className, ...props }: DropIndicatorProps & RefAttributes<HTMLElement>) {
  return (
    <AriaDropIndicator
      {...props}
      className={composeRenderProps(className, (value) => cn("gp-drop-indicator", value))}
    />
  );
}
