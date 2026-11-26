import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { IconCheck, IconChevronRight } from "@tabler/icons-react";

import { ConnectStepBlock, type ConnectFlowPort, type ConnectStepStart } from "./connect-step-block.js";
import { ProviderIcon, accountAnnotation, accountWindowLines, type WireAccount } from "./providers.js";
import { BADGE_TAGS, naturalName, stripVendorPrefix } from "../lib/names.js";
import { useFloatingPosition } from "../positioning/index.js";
import { Button } from "../primitives/button.js";
import { glyph } from "../primitives/glyph.js";
import { Input } from "../primitives/input.js";
import { useVoice } from "../voice/index.js";

export { naturalName } from "../lib/names.js";

/** A completion wire and one live model id on it. */
export interface ModelChoiceItem {
  readonly connection: string;
  readonly model: string;
}

/** Per-million-token USD rates for a catalog model. */
export interface ModelPricingHint {
  readonly prompt: number;
  readonly completion: number;
  readonly cacheRead?: number;
}

export interface ModelCapabilityItem {
  readonly supportsReasoning?: boolean;
  readonly reasoningEfforts?: readonly string[];
}

export interface OpenRouterProviderInfo {
  readonly key: string;
  readonly label: string;
  readonly icon?: string;
}

/** One completion connection, its live catalog, and its account summary. */
export interface ModelWireItem {
  readonly connection: string;
  readonly name: string;
  readonly choices: readonly ModelChoiceItem[];
  readonly account: WireAccount;
  readonly baseUrl?: string;
  readonly openrouter?: boolean;
  readonly modelNames?: Readonly<Record<string, string>>;
  readonly modelPricing?: Readonly<Record<string, ModelPricingHint>>;
  readonly modelCapabilities?: Readonly<Record<string, ModelCapabilityItem>>;
}

const SINGLE_PROVIDER_SEARCH_THRESHOLD = 20;

const OPENROUTER_DEFAULT_PROVIDER: OpenRouterProviderInfo = {
  key: "openrouter",
  label: "OpenRouter",
  icon: "openrouter",
};

const OPENROUTER_PROVIDERS: Readonly<Record<string, OpenRouterProviderInfo | undefined>> = {
  nvidia: { key: "nvidia", label: "NVIDIA", icon: "nvidia" },
  openai: { key: "openai", label: "OpenAI", icon: "openai" },
  anthropic: { key: "anthropic", label: "Anthropic", icon: "anthropic" },
  google: { key: "google", label: "Google", icon: "google" },
  "x-ai": { key: "xai", label: "xAI", icon: "xai" },
  xai: { key: "xai", label: "xAI", icon: "xai" },
  "meta-llama": { key: "meta", label: "Meta", icon: "meta" },
  meta: { key: "meta", label: "Meta", icon: "meta" },
  mistralai: { key: "mistral", label: "Mistral", icon: "mistral" },
  mistral: { key: "mistral", label: "Mistral", icon: "mistral" },
  deepseek: { key: "deepseek", label: "DeepSeek", icon: "deepseek" },
  qwen: { key: "qwen", label: "Qwen", icon: "qwen" },
  cohere: { key: "cohere", label: "Cohere", icon: "cohere" },
  perplexity: { key: "perplexity", label: "Perplexity", icon: "perplexity" },
  microsoft: { key: "microsoft", label: "Microsoft", icon: "microsoft" },
  amazon: { key: "amazon", label: "Amazon", icon: "amazon" },
  aws: { key: "amazon", label: "Amazon", icon: "amazon" },
  moonshotai: { key: "moonshot", label: "Moonshot", icon: "moonshot" },
  moonshot: { key: "moonshot", label: "Moonshot", icon: "moonshot" },
  minimax: { key: "minimax", label: "MiniMax", icon: "minimax" },
  "z-ai": { key: "zai", label: "Z.AI", icon: "zai" },
  zai: { key: "zai", label: "Z.AI", icon: "zai" },
  zhipu: { key: "zai", label: "Z.AI", icon: "zai" },
  thudm: { key: "zai", label: "Z.AI", icon: "zai" },
  openrouter: { key: "openrouter", label: "OpenRouter", icon: "openrouter" },
  huggingface: { key: "huggingface", label: "Hugging Face", icon: "huggingface" },
  huggingfaceh4: { key: "huggingface", label: "Hugging Face", icon: "huggingface" },
  ai21: { key: "ai21", label: "AI21", icon: "ai21" },
  "01-ai": { key: "zeroone", label: "01.AI", icon: "zeroone" },
  zeroone: { key: "zeroone", label: "01.AI", icon: "zeroone" },
  inflection: { key: "inflection", label: "Inflection", icon: "inflection" },
  liquid: { key: "liquid", label: "Liquid", icon: "liquid" },
  "stepfun-ai": { key: "stepfun", label: "StepFun", icon: "stepfun" },
  stepfun: { key: "stepfun", label: "StepFun", icon: "stepfun" },
  tencent: { key: "tencent", label: "Tencent", icon: "tencent" },
  baidu: { key: "baidu", label: "Baidu", icon: "baidu" },
  bytedance: { key: "bytedance", label: "ByteDance", icon: "bytedance" },
  "bytedance-research": { key: "bytedance", label: "ByteDance", icon: "bytedance" },
  alibaba: { key: "alibaba", label: "Alibaba", icon: "alibaba" },
  upstage: { key: "upstage", label: "Upstage", icon: "upstage" },
  snowflake: { key: "snowflake", label: "Snowflake", icon: "snowflake" },
  nousresearch: { key: "nous", label: "Nous Research" },
  nous: { key: "nous", label: "Nous Research" },
  "arcee-ai": { key: "arcee", label: "Arcee AI" },
  arcee: { key: "arcee", label: "Arcee AI" },
  allenai: { key: "allenai", label: "AllenAI" },
};

export function modelChoiceValue(choice: ModelChoiceItem): string {
  return JSON.stringify([choice.connection, choice.model]);
}

export function modelBadges(id: string, apiName?: string, pricing?: ModelPricingHint): string[] {
  const badges: string[] = [];
  const add = (tag: string): void => {
    const clean = tag.trim().toLowerCase();
    if (clean !== "" && BADGE_TAGS.has(clean) && !badges.includes(clean)) badges.push(clean);
  };
  const colonParts = id.trim().split(":");
  for (const part of colonParts.slice(1)) add(part);
  const baseSlug = stripVendorPrefix(colonParts[0] ?? "");
  const dashParts = baseSlug.split("-").filter((part) => part !== "");
  while (dashParts.length > 1) {
    const tail = dashParts[dashParts.length - 1]!.toLowerCase();
    if (!BADGE_TAGS.has(tail)) break;
    add(tail);
    dashParts.pop();
  }
  if (apiName !== undefined) {
    for (const match of apiName.matchAll(/\(([^()]+)\)/g)) {
      add(match[1]!);
    }
  }
  if (pricing?.prompt === 0 && pricing.completion === 0) {
    add("free");
  }
  return badges;
}

export function formatModelPricing(pricing: ModelPricingHint | undefined, badges: readonly string[] = []): string {
  if (badges.includes("free") || (pricing?.prompt === 0 && pricing.completion === 0)) {
    return "free";
  }
  if (pricing === undefined) return "";
  const prompt = formatRate(pricing.prompt);
  const completion = formatRate(pricing.completion);
  if (pricing.cacheRead !== undefined && pricing.cacheRead > 0) {
    return `$${formatRate(pricing.cacheRead)}/$${prompt}/$${completion}`;
  }
  return `$${prompt}/$${completion}`;
}

export function openrouterProvider(modelId: string): OpenRouterProviderInfo {
  const slash = modelId.indexOf("/");
  if (slash <= 0) return OPENROUTER_DEFAULT_PROVIDER;
  const rawSlug = modelId.slice(0, slash).trim().toLowerCase();
  const known = OPENROUTER_PROVIDERS[rawSlug];
  if (known !== undefined) return known;
  return { key: rawSlug, label: naturalName(rawSlug) };
}

interface PreparedChoice {
  readonly choice: ModelChoiceItem;
  readonly value: string;
  readonly label: string;
  readonly badges: readonly string[];
  readonly priceText: string;
  readonly provider?: OpenRouterProviderInfo;
  readonly searchText: string;
}

interface PreparedWire {
  readonly wire: ModelWireItem;
  readonly items: readonly PreparedChoice[];
}

type ViewState = "models" | { readonly start: ConnectStepStart } | { readonly landing: string };

/** Typed oRPC v2 transport port required by {@link ModelPickerBlock} for reauth flows and deleting connections. */
export interface ModelPickerPort extends ConnectFlowPort {
  readonly deleteConnection: (connectionId: string) => Promise<{ readonly deleted: boolean }>;
}

export interface ModelPickerBlockProps {
  readonly wires: readonly ModelWireItem[];
  readonly current: ModelChoiceItem;
  readonly disabled: boolean;
  readonly port: ModelPickerPort | null;
  readonly onChoose: (choice: ModelChoiceItem) => void;
  readonly onLook: (connections: readonly string[], drivers: readonly string[]) => void;
}

function useMatchMedia(query: string): boolean {
  const [matches, setMatches] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(query);
    setMatches(media.matches);
    if (typeof media.addEventListener !== "function") return;
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [query]);
  return matches;
}

/**
 * Pure model switcher menu supporting single-provider lists, multi-provider submenus, inline search, and reconnection.
 */
export function ModelPickerBlock({ wires, current, disabled, port, onChoose, onLook }: ModelPickerBlockProps) {
  const voice = useVoice();
  const id = useId();
  const isNarrow = useMatchMedia("(max-width: 40rem)");
  const root = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const wireRefs = useRef(new Map<string, HTMLDivElement>());
  const submenus = useRef(new Map<string, HTMLDivElement>());
  const shouldScroll = useRef(false);
  const interaction = useRef(0);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [subActive, setSubActive] = useState(0);
  const [view, setView] = useState<ViewState>("models");
  const [visible, setVisible] = useState(false);
  const [notice, setNotice] = useState("");
  const [removing, setRemoving] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const preparedWires = useMemo<readonly PreparedWire[]>(
    () =>
      wires.map((wire) => ({
        wire,
        items: wire.choices.map((choice) => prepareChoice(wire, choice)),
      })),
    [wires],
  );
  const preparedByConnection = useMemo(
    () => new Map(preparedWires.map((entry) => [entry.wire.connection, entry.items])),
    [preparedWires],
  );

  const singleWire = wires.length === 1 && !wires[0]!.account.needsAuth ? wires[0]! : undefined;
  const showSearch = singleWire == null || singleWire.choices.length > SINGLE_PROVIDER_SEARCH_THRESHOLD;
  const needle = showSearch ? query.trim().toLowerCase() : "";
  const searching = needle !== "";
  const flow = typeof view === "object" && "start" in view ? view.start : null;
  const landing = typeof view === "object" && "landing" in view ? view.landing : null;
  const currentValue = current.model.trim() === "" ? "" : modelChoiceValue(current);
  const currentWire = wires.find((wire) => wire.connection === current.connection);
  const results = useMemo(
    () =>
      searching
        ? preparedWires
            .map(({ wire, items }) => ({
              wire,
              items: items.filter((item) => item.searchText.includes(needle)),
            }))
            .filter((entry) => entry.items.length > 0)
        : [],
    [searching, preparedWires, needle],
  );
  const resultItems = useMemo(() => results.flatMap((entry) => entry.items), [results]);
  const authResults =
    searching && singleWire == null
      ? wires.filter((wire) => wire.account.needsAuth && wire.name.toLowerCase().includes(needle))
      : [];
  const singleItems =
    singleWire == null
      ? []
      : searching
        ? (results[0]?.items ?? [])
        : (preparedByConnection.get(singleWire.connection) ?? []);
  const openWire = searching || singleWire != null ? undefined : wires.find((wire) => wire.connection === open);
  const wireId = (index: number): string => `${id}-wire-${index}`;
  const optionId = (scope: string, index: number): string => `${id}-${scope}-${index}`;

  useFloatingPosition({
    triggerRef,
    floatingRef: root,
    isOpen: visible,
    placement: "top-start",
    offset: 4,
  });

  useEffect(() => {
    if (!shouldScroll.current) return;
    shouldScroll.current = false;
    for (const row of root.current?.querySelectorAll("[data-active]") ?? []) row.scrollIntoView({ block: "nearest" });
  }, [active, subActive, open]);

  const showModels = (wire: ModelWireItem): void => {
    const wireIndex = wires.indexOf(wire);
    if (wireIndex !== -1) setActive(wireIndex);
    if (wire.account.needsAuth) setQuery("");
    if (open !== wire.connection) {
      shouldScroll.current = true;
      setConfirmingDelete(null);
      setOpen(wire.connection);
      setSubActive(
        wire.account.needsAuth
          ? 0
          : Math.max(
              0,
              wire.choices.findIndex((choice) => modelChoiceValue(choice) === currentValue),
            ),
      );
    }
    if (!isNarrow) {
      const submenu = submenus.current.get(wire.connection);
      if (submenu != null && !submenu.matches(":popover-open")) submenu.showPopover();
    }
  };

  const pick = useCallback(
    (choice: ModelChoiceItem | undefined): void => {
      if (choice == null || wires.find((wire) => wire.connection === choice.connection)?.account.needsAuth) return;
      root.current?.hidePopover();
      onChoose(choice);
    },
    [onChoose, wires],
  );

  const wiresKey = wires
    .map((wire) => `${wire.connection}:${wire.account.needsAuth}:${wire.choices.length}`)
    .join("\0");
  useEffect(() => {
    if (!visible) return;
    onLook(
      wires.map((wire) => wire.connection),
      [],
    );
    return () => onLook([], []);
    // The keys stand for the lists: a new array each render is not a new look.
  }, [visible, wiresKey]);

  useEffect(() => {
    if (landing == null) return;
    const wire = wires.find((candidate) => candidate.connection === landing);
    if (wire == null) return;
    setView("models");
    setActive(wires.indexOf(wire));
    if (wires.length > 1) requestAnimationFrame(() => showModels(wire));
  }, [landing, wiresKey]);

  useEffect(() => {
    if (openWire?.account.needsAuth) setSubActive(0);
    if (open != null && !wires.some((wire) => wire.connection === open)) setOpen(null);
  }, [open, openWire?.account.needsAuth, wiresKey]);

  useEffect(() => {
    if (flow == null) (search.current ?? list.current)?.focus();
  }, [flow, showSearch]);

  const reconnect = (wire: ModelWireItem): void => {
    if (port == null || removing != null) return;
    submenus.current.get(wire.connection)?.hidePopover();
    setConfirmingDelete(null);
    setOpen(null);
    setView({ start: { driver: "", name: wire.name, reconnect: wire.connection } });
  };

  const remove = async (wire: ModelWireItem): Promise<void> => {
    if (port == null || removing != null) return;
    const mine = interaction.current;
    setRemoving(wire.connection);
    setNotice("");
    try {
      const result = await port.deleteConnection(wire.connection);
      if (result.deleted !== true) {
        throw new Error("Could not delete the provider. Try again.");
      }
      if (mine !== interaction.current) return;
      submenus.current.get(wire.connection)?.hidePopover();
      setConfirmingDelete(null);
      setOpen(null);
      setActive(0);
    } catch (error) {
      if (mine !== interaction.current) return;
      setNotice(error instanceof Error ? error.message : "Could not delete the provider. Try again.");
    } finally {
      setRemoving(null);
    }
  };

  const authActionCount = (wire: ModelWireItem): number => (confirmingDelete === wire.connection ? 3 : 2);

  const onKey = (event: KeyboardEvent<HTMLElement>): void => {
    const length =
      singleWire != null
        ? singleItems.length
        : ((openWire == null
            ? undefined
            : openWire.account.needsAuth
              ? authActionCount(openWire)
              : openWire.choices.length) ?? (searching ? resultItems.length + authResults.length : wires.length));
    const at = openWire == null ? active : subActive;
    const moves: Partial<Record<string, number>> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: length - 1 };
    const move = moves[event.key];
    if (move !== undefined) {
      event.preventDefault();
      if (length > 0) {
        shouldScroll.current = true;
        (openWire == null ? setActive : setSubActive)(Math.max(0, Math.min(length - 1, move)));
      }
      return;
    }
    if (singleWire != null) {
      if (event.key === "Enter") pick(singleItems.at(active)?.choice);
      else return;
    } else if (openWire != null) {
      if (event.key === "Enter") {
        if (openWire.account.needsAuth) {
          if (subActive === 0) reconnect(openWire);
          else if (confirmingDelete === openWire.connection) {
            if (subActive === 1) void remove(openWire);
            else {
              setConfirmingDelete(null);
              setSubActive(1);
            }
          } else {
            setConfirmingDelete(openWire.connection);
          }
        } else pick(openWire.choices.at(subActive));
      }
      if (event.key === "ArrowLeft") {
        submenus.current.get(openWire.connection)?.hidePopover();
        setConfirmingDelete(null);
        setOpen(null);
      }
    } else if (searching) {
      if (event.key === "Enter") {
        if (active < resultItems.length) pick(resultItems.at(active)?.choice);
        else {
          const wire = authResults.at(active - resultItems.length);
          if (wire != null) showModels(wire);
        }
      }
    } else if (event.key === "Enter" || event.key === "ArrowRight") {
      const wire = wires.at(active);
      if (wire != null) showModels(wire);
    } else {
      return;
    }
    if (event.key === "Enter" || event.key.startsWith("Arrow")) event.preventDefault();
  };

  const activeId =
    singleWire != null
      ? singleItems.length === 0
        ? undefined
        : optionId(searching ? "result" : singleWire.connection, active)
      : openWire != null
        ? optionId(openWire.connection, subActive)
        : searching
          ? active < resultItems.length
            ? optionId("result", active)
            : active < resultItems.length + authResults.length
              ? optionId("auth", active - resultItems.length)
              : undefined
          : active < wires.length
            ? wireId(active)
            : undefined;

  const renderChoices = (
    wire: ModelWireItem,
    items: readonly PreparedChoice[],
    scope: string,
    activeIndex: number,
    onPoint: (index: number) => void,
    startOffset = 0,
  ): ReactNode => {
    if (wire.openrouter && items.some((item) => item.provider !== undefined)) {
      const groups: { provider: OpenRouterProviderInfo; entries: { item: PreparedChoice; index: number }[] }[] = [];
      for (const [idx, item] of items.entries()) {
        const provider = item.provider ?? openrouterProvider(item.choice.model);
        const last = groups.at(-1);
        const index = startOffset + idx;
        if (last?.provider.key === provider.key) {
          last.entries.push({ item, index });
        } else {
          groups.push({ provider, entries: [{ item, index }] });
        }
      }
      return groups.map(({ provider, entries }) => (
        <div className="model-group" key={provider.key} role="group" aria-label={provider.label}>
          <div className="model-group-label" aria-hidden>
            <span>{provider.label}</span>
            {provider.icon === undefined ? null : <ProviderIcon provider={provider.icon} />}
          </div>
          {entries.map(({ item, index }) => (
            <ModelOption
              key={item.value}
              id={optionId(scope, index)}
              item={item}
              index={index}
              selected={item.value === currentValue}
              active={index === activeIndex}
              onPoint={onPoint}
              onPick={pick}
            />
          ))}
        </div>
      ));
    }
    return items.map((item, idx) => {
      const index = startOffset + idx;
      return (
        <ModelOption
          key={item.value}
          id={optionId(scope, index)}
          item={item}
          index={index}
          selected={item.value === currentValue}
          active={index === activeIndex}
          onPoint={onPoint}
          onPick={pick}
        />
      );
    });
  };

  const renderAuthActions = (wire: ModelWireItem): ReactNode => {
    const isConfirming = confirmingDelete === wire.connection;
    return (
      <>
        <Button
          variant="ghost"
          className="model-option model-option-action"
          role="menuitem"
          id={optionId(wire.connection, 0)}
          data-active={subActive === 0 ? "" : undefined}
          disabled={port == null || removing != null}
          onPointerMove={() => setSubActive(0)}
          onClick={() => reconnect(wire)}
        >
          Sign in again
        </Button>
        {isConfirming ? (
          <>
            <Button
              variant="ghost"
              className="model-option model-option-action"
              data-destructive=""
              role="menuitem"
              id={optionId(wire.connection, 1)}
              data-active={subActive === 1 ? "" : undefined}
              disabled={port == null || removing != null}
              onPointerMove={() => setSubActive(1)}
              onClick={() => void remove(wire)}
            >
              {removing === wire.connection ? "Deleting…" : "Confirm delete"}
            </Button>
            <Button
              variant="ghost"
              className="model-option model-option-action"
              role="menuitem"
              id={optionId(wire.connection, 2)}
              data-active={subActive === 2 ? "" : undefined}
              disabled={removing != null}
              onPointerMove={() => setSubActive(2)}
              onClick={() => {
                setConfirmingDelete(null);
                setSubActive(1);
              }}
            >
              Cancel
            </Button>
          </>
        ) : (
          <Button
            variant="ghost"
            className="model-option model-option-action"
            data-destructive=""
            role="menuitem"
            id={optionId(wire.connection, 1)}
            data-active={subActive === 1 ? "" : undefined}
            disabled={port == null || removing != null}
            onPointerMove={() => setSubActive(1)}
            onClick={() => {
              setConfirmingDelete(wire.connection);
              setSubActive(1);
            }}
          >
            {removing === wire.connection ? "Deleting…" : "Delete"}
          </Button>
        )}
      </>
    );
  };

  let resultOffset = 0;
  const currentApiName = currentWire?.modelNames?.[current.model];
  const currentPricing = currentWire?.modelPricing?.[current.model];
  const named = current.model.trim() === "" ? "" : naturalName(current.model, currentApiName);
  const currentBadges = current.model.trim() === "" ? [] : modelBadges(current.model, currentApiName, currentPricing);
  return (
    <>
      <Button
        ref={triggerRef}
        variant="ghost"
        className="model-trigger"
        popoverTarget={`${id}-root`}
        aria-haspopup="listbox"
        aria-expanded={visible}
        disabled={disabled}
        aria-label={`${voice.composer.modelLabel}: ${named === "" ? "none chosen" : named}`}
      >
        <span className={named === "" ? "model-trigger-name" : "model-trigger-name model-trigger-name-named"}>
          {named === "" ? "Choose a model" : named}
        </span>
        {currentBadges.map((badge) => (
          <span key={badge} className="model-badge">
            {badge}
          </span>
        ))}
        {wires.length > 1 && current.connection !== "" ? (
          <span className="model-trigger-wire">{currentWire?.name ?? current.connection}</span>
        ) : null}
      </Button>
      <div
        ref={root}
        id={`${id}-root`}
        popover="auto"
        className="model-menu model-picker"
        onToggle={(event) => {
          if (event.target !== event.currentTarget) return;
          setVisible(event.newState === "open");
          if (event.newState !== "open") {
            interaction.current += 1;
            setConfirmingDelete(null);
            setOpen(null);
            setView("models");
            return;
          }
          setConfirmingDelete(null);
          setOpen(null);
          setView("models");
          setQuery("");
          setNotice("");
          setNow(Date.now());
          shouldScroll.current = true;
          if (singleWire != null) {
            setActive(
              Math.max(
                0,
                singleWire.choices.findIndex((choice) => modelChoiceValue(choice) === currentValue),
              ),
            );
          } else {
            setActive(currentWire == null ? 0 : Math.max(0, wires.indexOf(currentWire)));
          }
          (search.current ?? list.current)?.focus();
        }}
      >
        <div className="model-sheet">
          {flow != null && port != null ? (
            <ConnectStepBlock
              key={`${flow.reconnect ?? flow.driver}:${flow.name}`}
              start={flow}
              port={port}
              onDone={(connection) => {
                setQuery("");
                setView({ landing: connection });
              }}
              onCancel={() => setView("models")}
            />
          ) : (
            <>
              {isNarrow && openWire != null ? (
                <div className="model-drilldown-head">
                  <Button
                    variant="ghost"
                    type="button"
                    className="model-back"
                    onClick={() => {
                      const prevWire = openWire.connection;
                      setConfirmingDelete(null);
                      setOpen(null);
                      requestAnimationFrame(() => wireRefs.current.get(prevWire)?.focus());
                    }}
                  >
                    ← All providers
                  </Button>
                  <span className="model-drilldown-title">{openWire.name}</span>
                </div>
              ) : null}
              <div
                ref={list}
                className="model-list"
                id={`${id}-list`}
                role={isNarrow && openWire?.account.needsAuth ? "menu" : "listbox"}
                aria-label={isNarrow && openWire != null ? openWire.name : "Models"}
                aria-activedescendant={showSearch ? undefined : activeId}
                tabIndex={showSearch ? undefined : -1}
                onKeyDown={showSearch ? undefined : onKey}
              >
                {landing != null ? (
                  <p className="model-empty" role="status">
                    Connected. Loading its models…
                  </p>
                ) : isNarrow && openWire != null ? (
                  openWire.account.needsAuth ? (
                    renderAuthActions(openWire)
                  ) : (
                    renderChoices(
                      openWire,
                      preparedByConnection.get(openWire.connection) ?? [],
                      openWire.connection,
                      subActive,
                      setSubActive,
                    )
                  )
                ) : singleWire != null ? (
                  singleItems.length === 0 ? (
                    <p className="model-empty" role="status">
                      No models match
                    </p>
                  ) : (
                    renderChoices(
                      singleWire,
                      singleItems,
                      searching ? "result" : singleWire.connection,
                      active,
                      setActive,
                    )
                  )
                ) : searching ? (
                  results.length === 0 && authResults.length === 0 ? (
                    <p className="model-empty" role="status">
                      No models match
                    </p>
                  ) : (
                    <>
                      {results.length === 1 && results[0]!.wire.openrouter
                        ? renderChoices(results[0]!.wire, results[0]!.items, "result", active, setActive)
                        : results.map(({ wire, items }) => {
                            const start = resultOffset;
                            resultOffset += items.length;
                            return (
                              <div className="model-group" key={wire.connection} role="group" aria-label={wire.name}>
                                {results.length > 1 ? (
                                  <div className="model-group-label" aria-hidden>
                                    <span>{wire.name}</span>
                                  </div>
                                ) : null}
                                {renderChoices(wire, items, "result", active, setActive, start)}
                              </div>
                            );
                          })}
                      {authResults.map((wire, at) => (
                        <div
                          key={wire.connection}
                          className="model-option provider-option"
                          role="option"
                          id={optionId("auth", at)}
                          aria-selected={false}
                          data-active={active === resultItems.length + at ? "" : undefined}
                          onPointerDown={(event) => event.preventDefault()}
                          onPointerMove={() => {
                            const nextIndex = resultItems.length + at;
                            if (active !== nextIndex) setActive(nextIndex);
                          }}
                          onClick={() => showModels(wire)}
                        >
                          <span className="model-option-name">{wire.name}</span>
                          <IconChevronRight {...glyph} aria-hidden />
                          <span className="provider-note">Please sign in again.</span>
                        </div>
                      ))}
                    </>
                  )
                ) : (
                  wires.map((wire, index) => {
                    const funds = accountAnnotation(wire.account, now);
                    const lines = accountWindowLines(wire.account, now);
                    const accountTitle = [wire.account.failed ? wire.account.detail : "", funds]
                      .filter((bit) => bit !== "")
                      .join("\n");
                    const statusText = wire.account.needsAuth
                      ? "Please sign in again."
                      : wire.account.failed
                        ? wire.account.description
                        : "";
                    const showAccount = statusText !== "" || wire.account.balance !== "" || lines.length > 0;
                    return (
                      <div
                        ref={(node) => {
                          if (node == null) wireRefs.current.delete(wire.connection);
                          else wireRefs.current.set(wire.connection, node);
                        }}
                        className="model-option model-wire"
                        id={wireId(index)}
                        key={wire.connection}
                        role="option"
                        aria-selected={wire === currentWire}
                        aria-haspopup={wire.account.needsAuth ? "menu" : "listbox"}
                        aria-expanded={open === wire.connection}
                        aria-controls={isNarrow ? `${id}-list` : `${id}-submenu-${index}`}
                        data-active={open == null && index === active ? "" : undefined}
                        data-open={open === wire.connection ? "" : undefined}
                        onPointerDown={(event) => event.preventDefault()}
                        onPointerEnter={(event) => {
                          if (!isNarrow && event.pointerType !== "touch") showModels(wire);
                        }}
                        onClick={() => showModels(wire)}
                      >
                        <span className="model-option-name">{wire.name}</span>
                        {showAccount ? (
                          <span className="model-wire-account" title={accountTitle === "" ? undefined : accountTitle}>
                            {statusText !== "" ? (
                              <span data-failed={wire.account.failed ? "" : undefined}>{statusText}</span>
                            ) : lines.length > 0 ? (
                              lines.map((line, at) => (
                                <span
                                  key={`${line.text}:${at}`}
                                  className="model-wire-funds"
                                  data-low={line.low ? "" : undefined}
                                >
                                  {line.text}
                                </span>
                              ))
                            ) : (
                              <span>{wire.account.balance}</span>
                            )}
                          </span>
                        ) : null}
                        <IconChevronRight {...glyph} aria-hidden className="model-wire-chevron" />
                      </div>
                    );
                  })
                )}
              </div>
              {notice === "" ? null : (
                <p className="model-empty" id={`${id}-notice`} role="alert">
                  {notice}
                </p>
              )}
              {showSearch ? (
                <div className="model-search-wrap">
                  <Input
                    id={`${id}-search`}
                    ref={search}
                    type="text"
                    role="combobox"
                    className="model-search"
                    placeholder="Search by model name"
                    aria-label="Search by model name"
                    aria-describedby={notice === "" ? undefined : `${id}-notice`}
                    aria-expanded="true"
                    aria-haspopup="listbox"
                    aria-controls={
                      openWire == null || isNarrow ? `${id}-list` : `${id}-submenu-${wires.indexOf(openWire)}`
                    }
                    aria-activedescendant={activeId}
                    value={query}
                    onChange={(event) => {
                      if (open != null) submenus.current.get(open)?.hidePopover();
                      setConfirmingDelete(null);
                      setOpen(null);
                      setQuery(event.target.value);
                      setActive(0);
                    }}
                    onKeyDown={onKey}
                  />
                </div>
              ) : null}
            </>
          )}
        </div>
        {singleWire == null && !isNarrow
          ? wires.map((wire, index) => (
              <ModelSubmenuSurface
                key={wire.connection}
                id={id}
                index={index}
                connection={wire.connection}
                name={wire.name}
                role={wire.account.needsAuth ? "menu" : "listbox"}
                isOpen={open === wire.connection}
                wireRefs={wireRefs}
                submenus={submenus}
                onKeyDown={(event) => {
                  if (!wire.account.needsAuth) return;
                  const maxIdx = authActionCount(wire) - 1;
                  const next =
                    event.key === "ArrowDown"
                      ? Math.min(maxIdx, subActive + 1)
                      : event.key === "End"
                        ? maxIdx
                        : event.key === "ArrowUp"
                          ? Math.max(0, subActive - 1)
                          : event.key === "Home"
                            ? 0
                            : null;
                  if (next == null) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setSubActive(next);
                  [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")].at(next)?.focus();
                }}
                onToggle={(event) => {
                  if (event.newState === "open") {
                    setActive(index);
                    setConfirmingDelete(null);
                    setOpen(wire.connection);
                    setSubActive(
                      Math.max(
                        0,
                        wire.choices.findIndex((choice) => modelChoiceValue(choice) === currentValue),
                      ),
                    );
                  } else {
                    setConfirmingDelete((shown) => (shown === wire.connection ? null : shown));
                    setOpen((shown) => (shown === wire.connection ? null : shown));
                  }
                }}
              >
                {open === wire.connection && wire.account.needsAuth
                  ? renderAuthActions(wire)
                  : open === wire.connection
                    ? renderChoices(
                        wire,
                        preparedByConnection.get(wire.connection) ?? [],
                        wire.connection,
                        subActive,
                        setSubActive,
                      )
                    : null}
              </ModelSubmenuSurface>
            ))
          : null}
      </div>
    </>
  );
}

function ModelSubmenuSurface({
  id,
  index,
  connection,
  name,
  role = "listbox",
  isOpen,
  wireRefs,
  submenus,
  onKeyDown,
  onToggle,
  children,
}: {
  readonly id: string;
  readonly index: number;
  readonly connection: string;
  readonly name: string;
  readonly role?: "listbox" | "menu";
  readonly isOpen: boolean;
  readonly wireRefs: RefObject<Map<string, HTMLDivElement>>;
  readonly submenus: RefObject<Map<string, HTMLDivElement>>;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly onToggle: ComponentProps<"div">["onToggle"];
  readonly children: ReactNode;
}) {
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    triggerRef.current = wireRefs.current.get(connection) ?? null;
  }, [wireRefs, connection, isOpen]);

  useFloatingPosition({
    triggerRef,
    floatingRef: submenuRef,
    isOpen,
    placement: "right-start",
    offset: 4,
  });

  return (
    <div
      ref={(node) => {
        submenuRef.current = node;
        if (node == null) submenus.current.delete(connection);
        else submenus.current.set(connection, node);
      }}
      id={`${id}-submenu-${index}`}
      popover="auto"
      className="model-menu model-submenu"
      role={role}
      aria-label={name}
      onKeyDown={onKeyDown}
      onToggle={onToggle}
    >
      {children}
    </div>
  );
}

function prepareChoice(wire: ModelWireItem, choice: ModelChoiceItem): PreparedChoice {
  const apiName = wire.modelNames?.[choice.model];
  const pricing = wire.modelPricing?.[choice.model];
  const label = naturalName(choice.model, apiName);
  const badges = modelBadges(choice.model, apiName, pricing);
  const priceText = wire.openrouter ? formatModelPricing(pricing, badges) : "";
  const provider = wire.openrouter && choice.model.includes("/") ? openrouterProvider(choice.model) : undefined;
  const vendor = provider?.label ?? "";
  return {
    choice,
    value: modelChoiceValue(choice),
    label,
    badges,
    priceText,
    ...(provider === undefined ? {} : { provider }),
    searchText: `${wire.name} ${vendor} ${choice.model} ${label} ${badges.join(" ")}`.toLowerCase(),
  };
}

const ModelOption = memo(function ModelOptionRow({
  id,
  item,
  index,
  selected,
  active,
  onPoint,
  onPick,
}: {
  readonly id: string;
  readonly item: PreparedChoice;
  readonly index: number;
  readonly selected: boolean;
  readonly active: boolean;
  readonly onPoint: (index: number) => void;
  readonly onPick: (choice: ModelChoiceItem) => void;
}) {
  return (
    <div
      className="model-option"
      id={id}
      role="option"
      aria-selected={selected}
      data-active={active ? "" : undefined}
      onPointerDown={(event) => event.preventDefault()}
      onPointerMove={() => {
        if (!active) onPoint(index);
      }}
      onClick={() => onPick(item.choice)}
    >
      <div className="model-option-title">
        <span className="model-option-name">{item.label}</span>
        {item.badges.map((badge) => (
          <span key={badge} className="model-badge">
            {badge}
          </span>
        ))}
      </div>
      <div className="model-option-meta">
        {item.priceText === "" ? null : <span className="model-pricing">{item.priceText}</span>}
        {selected ? <IconCheck {...glyph} aria-hidden className="model-option-check" /> : null}
      </div>
    </div>
  );
});

function formatRate(rate: number): string {
  return Number(rate.toFixed(4)).toString();
}
