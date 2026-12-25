import {
  cloneElement,
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
  type DOMAttributes,
  type ReactElement,
  type ReactNode,
  type RefAttributes,
} from "react";
import {
  Button,
  ComboBox as AriaComboBox,
  FieldError,
  Focusable,
  Group,
  Input,
  Label,
  ListBox,
  ListBoxItem,
  Menu as AriaMenu,
  MenuItem as AriaMenuItem,
  MenuSection as AriaMenuSection,
  Popover as AriaPopover,
  Select as AriaSelect,
  SelectValue,
  SubmenuTrigger as AriaSubmenuTrigger,
  Text,
  Tooltip as AriaTooltip,
  TooltipTrigger,
  composeRenderProps,
  type ComboBoxProps,
  type Key,
  type MenuItemProps,
  type MenuProps,
  type MenuSectionProps,
  type PopoverProps,
  type SelectProps,
  type ValidationResult,
} from "react-aria-components";

import { useFieldLabelHint } from "./label-hint.js";
import { ModalDialog } from "./modal-dialog.js";
import { cn } from "../lib/cn.js";
import type { FloatingPlacement } from "../positioning/floating.js";
import { EMPHASIS_BOUNDARY, PROMINENCE_BOUNDARY, SURFACE_BOUNDARY } from "../theme/index.js";
import { useVoice } from "../voice/index.js";

export function Select<T, M extends "single" | "multiple" = "single">({
  className,
  ...props
}: SelectProps<T, M> & RefAttributes<HTMLDivElement>) {
  return <AriaSelect {...props} className={composeRenderProps(className, (value) => cn("gp-anchored-field", value))} />;
}

export function ComboBox<T extends object>({ className, ...props }: ComboBoxProps<T> & RefAttributes<HTMLDivElement>) {
  return (
    <AriaComboBox {...props} className={composeRenderProps(className, (value) => cn("gp-anchored-field", value))} />
  );
}

export function Menu<T extends object>({ className, ...props }: MenuProps<T> & RefAttributes<HTMLDivElement>) {
  return <AriaMenu {...props} className={composeRenderProps(className, (value) => cn("gp-anchored-list", value))} />;
}

export const MenuItem = forwardRef<HTMLDivElement, MenuItemProps>(function MenuItemControl(
  { className, ...props },
  ref,
) {
  return (
    <AriaMenuItem
      {...props}
      ref={ref}
      className={composeRenderProps(className, (value) => cn("label gp-anchored-item", value))}
    />
  );
});

export function MenuSection<T extends object>({ className, ...props }: MenuSectionProps<T>) {
  return <AriaMenuSection {...props} className={cn("gp-anchored-section", className)} />;
}

// Collection branch components must remain RAC branches, rather than adding DOM
// around their children. Styling belongs to MenuItem and the popover shell.
export const SubmenuTrigger: typeof AriaSubmenuTrigger = AriaSubmenuTrigger;

function toRacPlacement(
  placement: FloatingPlacement | PopoverProps["placement"] | undefined,
): PopoverProps["placement"] {
  if (placement === undefined) return undefined;
  switch (placement) {
    case "bottom-start":
      return "bottom start";
    case "bottom-end":
      return "bottom end";
    case "top-start":
      return "top start";
    case "top-end":
      return "top end";
    case "right-start":
      return "right top";
    case "right-end":
      return "right bottom";
    case "left-start":
      return "left top";
    case "left-end":
      return "left bottom";
    default:
      return placement;
  }
}

export interface NativePopoverProps
  extends Omit<PopoverProps, "children" | "className" | "style" | "placement" | "restoreFocus"> {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  /** @deprecated Handled automatically by React Aria Popover. */
  popover?: "auto" | "manual";
  /** @deprecated Handled automatically by React Aria Popover. */
  lightDismiss?: boolean;
  placement?: FloatingPlacement | PopoverProps["placement"];
  matchTriggerWidth?: boolean;
  restoreFocus?: boolean;
}

/** Accessible portaled overlay powered by public React Aria `<Popover>`. */
export const NativePopover = forwardRef<HTMLElement, NativePopoverProps>(function NativePopoverControl(
  {
    children,
    className,
    style,
    popover: _popover,
    lightDismiss: _lightDismiss,
    placement,
    matchTriggerWidth,
    restoreFocus,
    isNonModal,
    offset = 4,
    ...rest
  },
  forwardedRef,
) {
  const racPlacement = toRacPlacement(placement);
  const resolvedNonModal = isNonModal ?? (restoreFocus === false ? true : undefined);
  return (
    <AriaPopover
      {...rest}
      ref={forwardedRef}
      placement={racPlacement}
      offset={offset}
      isNonModal={resolvedNonModal}
      data-match-trigger-width={matchTriggerWidth ? "" : undefined}
      className={cn("gp-native-popover", SURFACE_BOUNDARY, PROMINENCE_BOUNDARY, EMPHASIS_BOUNDARY, className)}
      style={style}
    >
      {children}
    </AriaPopover>
  );
});

export interface AnchoredOption {
  id: Key;
  label: string;
  description?: string;
  isDisabled?: boolean;
}

interface FieldContent {
  label: ReactNode;
  description?: ReactNode;
  errorMessage?: ReactNode | ((validation: ValidationResult) => ReactNode);
  options: readonly AnchoredOption[];
  className?: string;
}

export interface DropdownSelectProps
  extends Omit<SelectProps<AnchoredOption>, "children" | "items" | "className">, FieldContent {}

export const DropdownSelect = forwardRef<HTMLButtonElement, DropdownSelectProps>(function DropdownSelectControl(
  { label, description, errorMessage, options, className, disabledKeys, ...props },
  ref,
) {
  const hint = useFieldLabelHint();
  return (
    <Select
      {...props}
      className={className}
      disabledKeys={disabledKeys ?? options.filter((item) => item.isDisabled).map((item) => item.id)}
    >
      {hint == null ? (
        <Label className="gp-anchored-label">{label}</Label>
      ) : (
        <div className="gp-field-label-row">
          <Label className="gp-anchored-label">{label}</Label>
          {hint}
        </div>
      )}
      <Button ref={ref} className="gp-anchored-trigger">
        <SelectValue />
        <span aria-hidden="true">▾</span>
      </Button>
      {description != null && (
        <Text slot="description" className="gp-anchored-description">
          {description}
        </Text>
      )}
      <FieldError className="gp-anchored-error">{errorMessage}</FieldError>
      <NativePopover>
        <ListBox items={options} className="gp-anchored-list">
          {(item) => (
            <ListBoxItem id={item.id} textValue={item.label} className="gp-anchored-item">
              <Text slot="label">{item.label}</Text>
              {item.description && (
                <Text slot="description" className="gp-anchored-description">
                  {item.description}
                </Text>
              )}
            </ListBoxItem>
          )}
        </ListBox>
      </NativePopover>
    </Select>
  );
});

export interface AutocompleteProps
  extends Omit<ComboBoxProps<AnchoredOption>, "children" | "items" | "defaultItems" | "className">, FieldContent {
  placeholder?: string;
  inputClassName?: string;
  spellCheck?: boolean;
  onBlur?: ComponentProps<typeof Input>["onBlur"];
  onKeyDown?: ComponentProps<typeof Input>["onKeyDown"];
}

export const Autocomplete = forwardRef<HTMLInputElement, AutocompleteProps>(function AutocompleteControl(
  {
    label,
    description,
    errorMessage,
    options,
    className,
    placeholder,
    inputClassName,
    spellCheck,
    onBlur,
    onKeyDown,
    disabledKeys,
    ...props
  },
  ref,
) {
  const voice = useVoice();
  const hint = useFieldLabelHint();
  return (
    <ComboBox
      {...props}
      defaultItems={options}
      className={className}
      disabledKeys={disabledKeys ?? options.filter((item) => item.isDisabled).map((item) => item.id)}
    >
      {hint == null ? (
        <Label className="gp-anchored-label">{label}</Label>
      ) : (
        <div className="gp-field-label-row">
          <Label className="gp-anchored-label">{label}</Label>
          {hint}
        </div>
      )}
      <Group className="gp-anchored-input-group">
        <Input
          ref={ref}
          placeholder={placeholder}
          spellCheck={spellCheck}
          onBlur={onBlur}
          onKeyDown={onKeyDown}
          className={cn("gp-anchored-input", inputClassName)}
        />
        <Button className="gp-anchored-trigger" aria-label={voice.select.showSuggestions}>
          ▾
        </Button>
      </Group>
      {description != null && (
        <Text slot="description" className="gp-anchored-description">
          {description}
        </Text>
      )}
      <FieldError className="gp-anchored-error">{errorMessage}</FieldError>
      <NativePopover restoreFocus={false} matchTriggerWidth>
        <ListBox
          className="gp-anchored-list"
          renderEmptyState={() => <div className="gp-anchored-empty">{voice.select.noMatches}</div>}
        >
          {(item: AnchoredOption) => (
            <ListBoxItem id={item.id} textValue={item.label} className="gp-anchored-item">
              <Text slot="label">{item.label}</Text>
              {item.description && (
                <Text slot="description" className="gp-anchored-description">
                  {item.description}
                </Text>
              )}
            </ListBoxItem>
          )}
        </ListBox>
      </NativePopover>
    </ComboBox>
  );
});

export interface TooltipProps {
  children: ReactElement<{ "aria-describedby"?: string }>;
  content: ReactNode;
  delay?: number;
  closeDelay?: number;
}

function isIntrinsicElement(element: ReactElement): element is ReactElement<DOMAttributes<Element>, string> {
  return typeof element.type === "string";
}

/** Noninteractive hint powered by React Aria `TooltipTrigger` + tap-to-toggle touch support. */
export function Tooltip({ children, content, delay = 600, closeDelay = 100 }: TooltipProps) {
  const id = useId();
  const triggerRef = useRef<HTMLSpanElement>(null);
  const touchPinnedRef = useRef(false);
  const [isOpen, setOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    const onOutsidePointerDown = (event: PointerEvent) => {
      if (triggerRef.current != null && !triggerRef.current.contains(event.target as Node)) {
        touchPinnedRef.current = false;
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onOutsidePointerDown);
    return () => document.removeEventListener("pointerdown", onOutsidePointerDown);
  }, [isOpen]);

  const describedTrigger = cloneElement(children, {
    "aria-describedby": [children.props["aria-describedby"], id].filter(Boolean).join(" "),
  });

  return (
    <span
      className="gp-anchored-tooltip-trigger"
      ref={triggerRef}
      onPointerDown={(event) => {
        if (event.pointerType === "touch" || event.pointerType === "pen") {
          touchPinnedRef.current = !touchPinnedRef.current;
          setOpen(touchPinnedRef.current);
        } else {
          touchPinnedRef.current = false;
        }
      }}
    >
      <TooltipTrigger
        delay={delay}
        closeDelay={closeDelay}
        isOpen={isOpen}
        onOpenChange={(next) => {
          if (!next) touchPinnedRef.current = false;
          setOpen(next);
        }}
      >
        {isIntrinsicElement(describedTrigger) ? <Focusable>{describedTrigger}</Focusable> : describedTrigger}
        <AriaTooltip
          offset={6}
          placement="top"
          className={cn(
            "gp-native-popover gp-anchored-tooltip",
            SURFACE_BOUNDARY,
            PROMINENCE_BOUNDARY,
            EMPHASIS_BOUNDARY,
          )}
        >
          <span aria-hidden="true">{content}</span>
        </AriaTooltip>
      </TooltipTrigger>
      <span id={id} role="tooltip" className="gp-anchored-sr-only">
        {content}
      </span>
    </span>
  );
}

export interface DialogProps {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  label: ReactNode;
  children: ReactNode;
  className?: string;
}

/** A modal dialog backed by unified {@link ModalDialog} with React Aria focus and Escape ownership. */
export const Dialog = forwardRef<HTMLElement, DialogProps>(function DialogControl(
  { isOpen, onOpenChange, label, children, className },
  forwardedRef,
) {
  const id = useId();
  return (
    <ModalDialog
      ref={forwardedRef}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      aria-labelledby={id}
      className={cn("gp-native-dialog", className)}
    >
      <h2 id={id}>{label}</h2>
      {children}
    </ModalDialog>
  );
});

export {
  Heading,
  Label,
  ListBox,
  ListBoxItem,
  MenuTrigger,
  SelectValue,
  type SubmenuTriggerProps,
} from "react-aria-components";
