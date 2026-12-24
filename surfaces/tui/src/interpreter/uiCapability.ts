/**
 * ONE NODE, STATIC DECLARATIVE CONSTRUCTORS + CONTEXT-AWARE PROJECTIONS.
 * Chrome branches on visible children, not on which constructor minted the
 * node. Activate is Enter on this node: children present → drill; none → fire
 * `:action` (a list of named leaves, in order) and pass composer text as
 * `:input`. The list is the sequence; Tea walks it.
 *
 * Local overlay surfaces (`surfaceNotice`, `surfaceConfirm`, `surfaceInput`,
 * `surfaceOpenUrl`) bake `surface/resolve` leaves resolved inside the TUI.
 */
import type { ConnectionRow } from "@inhuman.tools/harness-contract";
import {
  formatReasoningEffortLabel,
  REASONING_EFFORTS,
  type ReasoningEffort,
  reasoningEffortOf,
  reasoningProfileFor,
  type ReasoningProfileHint,
  type SessionRoot,
  willEffortSwitchDropCache,
} from "@inhuman.tools/harness-model";
import { z } from "zod";

export const SURFACE_RESOLVE_OP = "surface/resolve";

export type UiHealth = "ok" | "degraded" | "failed";
export type PluginReadCall = (plugin: string, action: string, input?: Record<string, unknown>) => unknown;

export type UiDriverLike = {
  readonly name: string;
  readonly description?: string;
  readonly abilityClaim: readonly string[];
  readonly multiplicity?: string;
  readonly offers: readonly unknown[];
};

export type UiConnectionLike = {
  readonly id: string;
  readonly name: string;
  readonly driver?: UiDriverLike | null;
  readonly readyState?: string | null;
  readonly error: string;
  readonly issue?: string | false;
  readonly configuration: unknown;
  readonly live: unknown;
};

export type UiPluginLike = {
  readonly id?: string;
  readonly pluginName: string;
  readonly sourceNpm: string;
  readonly sourceVersion: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly foreground: boolean;
  readonly problem?: string | null;
};

export type UiKernelLike = {
  readonly drivers: Readonly<Record<string, UiDriverLike>>;
  readonly connections: Readonly<Record<string, UiConnectionLike>>;
  readonly plugins?: Readonly<Record<string, UiPluginLike>>;
  readonly kvs: Readonly<Record<string, string | undefined>>;
  readonly lastUsedConnectionModel: Readonly<Record<string, string | undefined>>;
};

export type UiEvalConfig = {
  readonly kernel?: UiKernelLike;
  readonly session?: SessionRoot;
  readonly connectionRows?: readonly ConnectionRow[];
  readonly invokePlugin?: PluginReadCall;
};

export type UiCommandDef =
  | {
      readonly kind: "choice";
      readonly context?: "connect" | "model" | "effort" | "mcp" | "plugins" | "goal" | "plan";
      readonly name?: string;
      readonly description?: string;
      readonly annotation?: string;
      readonly alias?: readonly string[];
      readonly healthStatus?: UiHealth;
      readonly healthAnnotation?: string;
      readonly hotkey?: string;
      readonly action?: readonly UiCommandDef[];
      readonly alternateActions?: readonly UiCommandDef[];
      readonly choices?: readonly UiCommandDef[];
      readonly secret?: boolean;
    }
  | {
      readonly kind: "action";
      readonly op: string;
      readonly name?: string;
      readonly description?: string;
      readonly hotkey?: string;
      readonly alias?: readonly string[];
      readonly params?: Readonly<Record<string, unknown>>;
    };

const uiCommandDefSchema: z.ZodType<UiCommandDef> = z.lazy(() =>
  z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("choice"),
      context: z.enum(["connect", "model", "effort", "mcp", "plugins", "goal", "plan"]).optional(),
      name: z.string().optional(),
      description: z.string().optional(),
      annotation: z.string().optional(),
      alias: z.array(z.string()).optional(),
      healthStatus: z.enum(["ok", "degraded", "failed"]).optional(),
      healthAnnotation: z.string().optional(),
      hotkey: z.string().optional(),
      action: z.array(uiCommandDefSchema).optional(),
      alternateActions: z.array(uiCommandDefSchema).optional(),
      choices: z.array(uiCommandDefSchema).optional(),
      secret: z.boolean().optional(),
    }),
    z.object({
      kind: z.literal("action"),
      op: z.string(),
      name: z.string().optional(),
      description: z.string().optional(),
      hotkey: z.string().optional(),
      alias: z.array(z.string()).optional(),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
  ]),
);

function parseUiCommandDef(source: string): UiCommandDef | null {
  try {
    const parsedJson: unknown = JSON.parse(source);
    const result = uiCommandDefSchema.safeParse(parsedJson);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export class UiNode {
  constructor(
    readonly name: string,
    readonly description: string,
    readonly aliases: readonly string[],
    readonly health: UiHealth,
    readonly healthAnnotation: string,
    readonly hotkey: string | undefined,
    readonly action: readonly UiNode[],
    readonly alternateActions: readonly UiNode[],
    readonly choices: readonly UiNode[],
    readonly op: string | null,
    readonly params: Readonly<Record<string, unknown>>,
    readonly secret: boolean = false,
    readonly annotation: string = "",
  ) {}
}

export type UiChoiceInput = {
  readonly name?: string;
  readonly description?: string;
  readonly annotation?: string;
  readonly alias?: readonly string[];
  readonly healthStatus?: UiHealth;
  readonly healthAnnotation?: string;
  readonly hotkey?: string;
  readonly action?: readonly UiNode[];
  readonly alternateActions?: readonly UiNode[];
  readonly choices?: readonly UiNode[];
  readonly secret?: boolean;
};

export type UiActionInput = {
  readonly name?: string;
  readonly description?: string;
  readonly hotkey?: string;
  readonly alias?: readonly string[];
  readonly params?: Readonly<Record<string, unknown>>;
};

export function uiChoice(input: UiChoiceInput = {}): UiNode {
  return new UiNode(
    input.name ?? "",
    input.description ?? "",
    input.alias ?? [],
    input.healthStatus ?? "ok",
    input.healthAnnotation ?? "",
    input.hotkey,
    input.action ?? [],
    input.alternateActions ?? [],
    input.choices ?? [],
    null,
    {},
    input.secret ?? false,
    input.annotation ?? "",
  );
}

export function uiAction(op: string, input: UiActionInput = {}): UiNode {
  return new UiNode(
    input.name ?? op,
    input.description ?? "",
    input.alias ?? [],
    "ok",
    "",
    input.hotkey,
    [],
    [],
    [],
    op,
    input.params ?? {},
  );
}

function surfaceResolveLeaf(name: string, params: Record<string, unknown>, hotkey?: string): UiNode {
  return new UiNode(name, "", [], "ok", "", hotkey, [], [], [], SURFACE_RESOLVE_OP, params);
}

export function surfaceConfirm(
  input: { readonly title?: string; readonly name?: string; readonly description?: string } = {},
): UiNode {
  const title = input.name ?? input.title ?? "Confirm";
  return new UiNode(
    title,
    input.description ?? "",
    [],
    "ok",
    "",
    undefined,
    [surfaceResolveLeaf("Confirm", { kind: "accept" })],
    [surfaceResolveLeaf("Cancel", { kind: "cancel" }, "escape")],
    [],
    null,
    {},
  );
}

export function surfaceInput(
  input: { readonly name?: string; readonly description?: string; readonly secret?: boolean } = {},
): UiNode {
  const name = input.name ?? "Input";
  return new UiNode(
    name,
    input.description ?? "",
    [],
    "ok",
    "",
    undefined,
    [surfaceResolveLeaf(name, { kind: "text", input: "" })],
    [surfaceResolveLeaf("Cancel", { kind: "cancel" }, "escape")],
    [],
    null,
    {},
    input.secret ?? false,
  );
}

export function surfaceOpenUrl(input: {
  readonly url: string;
  readonly name?: string;
  readonly description?: string;
  readonly input?: "text" | "secret";
}): UiNode {
  const wantsInput = input.input !== undefined;
  return new UiNode(
    input.name ?? "Continue",
    input.description ?? "",
    [],
    "ok",
    "",
    undefined,
    [surfaceResolveLeaf("Continue", wantsInput ? { kind: "text", input: "" } : { kind: "opened", url: input.url })],
    [surfaceResolveLeaf("Cancel", { kind: "cancel" }, "escape")],
    [],
    null,
    { url: input.url },
    input.input === "secret",
  );
}

export function surfaceNotice(
  input: { readonly message?: string; readonly name?: string; readonly description?: string } = {},
): UiNode {
  const message = input.message ?? "";
  const title = input.name ?? (message === "" ? "Notice" : message);
  const description = input.description ?? "";
  return new UiNode(
    title,
    description === "" ? message : description,
    [],
    "ok",
    "",
    undefined,
    [surfaceResolveLeaf("Dismiss", { kind: "dismiss" })],
    [surfaceResolveLeaf("Dismiss", { kind: "dismiss" }, "escape")],
    [],
    null,
    {},
  );
}

// ---------------------------------------------------------------------------
// Context-aware command builders (/connect, /model, /mcp, /compact, /goal, /plan)
// ---------------------------------------------------------------------------

const CHATGPT_PLANS: Readonly<Record<string, string>> = {
  free: "ChatGPT Free",
  plus: "ChatGPT Plus",
  pro: "ChatGPT Pro",
  go: "ChatGPT Go",
  team: "ChatGPT Team",
  business: "ChatGPT Business",
  enterprise: "ChatGPT Enterprise",
};

const GROK_PLANS: Readonly<Record<string, string>> = {
  super_grok: "SuperGrok",
  supergrok: "SuperGrok",
  super_grok_heavy: "SuperGrok Heavy",
  supergrok_heavy: "SuperGrok Heavy",
  grok_heavy: "SuperGrok Heavy",
  heavy: "SuperGrok Heavy",
  super_grok_pro: "SuperGrok Pro",
  supergrokpro: "SuperGrok Pro",
  grok_pro: "SuperGrok Pro",
  grokpro: "SuperGrok Pro",
  super_grok_plus: "SuperGrok Plus",
  supergrokplus: "SuperGrok Plus",
  super_grok_lite: "SuperGrok Lite",
  supergroklite: "SuperGrok Lite",
  premium: "SuperGrok",
  premium_plus: "SuperGrok",
  premiumplus: "SuperGrok",
  x_premium_plus: "X Premium Plus",
  xpremiumplus: "X Premium Plus",
  x_premium: "X Premium",
  xpremium: "X Premium",
  x_basic: "X Basic",
  xbasic: "X Basic",
  free: "Free",
};

function asList(x: unknown): readonly unknown[] {
  return Array.isArray(x) ? x : [];
}

function asDict(x: unknown): Record<string, unknown> {
  return typeof x === "object" && x !== null && !Array.isArray(x) ? (x as Record<string, unknown>) : {};
}

function text(x: unknown): string {
  return typeof x === "string" ? x : "";
}

function liveOf(c: UiConnectionLike): Record<string, unknown> {
  return asDict(c.live);
}

function driverCan(d: UiDriverLike | null | undefined): readonly string[] {
  return d ? asList(d.abilityClaim).filter((item): item is string => typeof item === "string") : [];
}

function parseJsonValue(raw: string): unknown {
  if (raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function rowMapOf(rows?: readonly ConnectionRow[]): ReadonlyMap<string, ConnectionRow> {
  const map = new Map<string, ConnectionRow>();
  if (rows === undefined) return map;
  for (const row of rows) map.set(row.connectionId, row);
  return map;
}

function modelsOf(c: UiConnectionLike, row?: ConnectionRow): readonly string[] {
  if (row !== undefined) {
    const parsed = parseJsonValue(row.modelsJson);
    if (Array.isArray(parsed)) return parsed.filter((item): item is string => typeof item === "string");
  }
  return asList(liveOf(c).models).filter((item): item is string => typeof item === "string");
}

function modelCapabilitiesOf(c: UiConnectionLike, row?: ConnectionRow): Record<string, unknown> {
  if (row !== undefined) {
    const parsed = parseJsonValue(row.modelCapabilitiesJson);
    if (parsed !== undefined && typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  }
  return asDict(liveOf(c).modelCapabilities);
}

function extractVersion(s: string): string {
  return /\d+(?:\.\d+)*/.exec(s)?.[0] ?? "";
}

function versionNumbers(v: string): readonly number[] {
  if (v === "") return [];
  return v
    .split(".")
    .filter((part) => part !== "")
    .map(Number);
}

function versionGreater(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= a.length) return false;
    if (i >= b.length) return true;
    if (a[i]! > b[i]!) return true;
    if (a[i]! < b[i]!) return false;
  }
  return false;
}

function bestModel(models: readonly string[]): string {
  if (models.length === 0) return "";
  let best = models[0]!;
  let bestVer = versionNumbers(extractVersion(best));
  for (let i = 1; i < models.length; i++) {
    const candidate = models[i]!;
    const ver = versionNumbers(extractVersion(candidate));
    if (versionGreater(ver, bestVer)) {
      best = candidate;
      bestVer = ver;
    }
  }
  return best;
}

function planKey(raw: unknown): string {
  const s = text(raw).toLowerCase();
  let acc = "";
  let pendingUs = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === " " || c === "-") {
      pendingUs = true;
    } else if (pendingUs) {
      acc += `_${c}`;
      pendingUs = false;
    } else {
      acc += c;
    }
  }
  return acc;
}

function planBesideProduct(product: string, plan: string): string {
  if (plan === "") return "";
  const prefix = `${product} `;
  if (plan === product) return plan;
  if (plan.startsWith(prefix)) return plan.slice(prefix.length);
  return plan;
}

function planCaption(product: string, identity: Record<string, unknown>): string {
  const raw = text(identity.plan);
  const key = planKey(raw);
  const table = product === "Grok" ? GROK_PLANS : CHATGPT_PLANS;
  const hit = key !== "" ? table[key] : undefined;
  const short = key === "" ? "" : (hit ?? raw);
  const core = planBesideProduct(product, short);
  const label = core !== "" ? core : short !== "" ? short : product !== "" ? product : "";
  if (label === "") return "";
  if (label.toLowerCase().includes("subscription")) return label;
  return `${label} subscription`;
}

function fixed2(n: number): string {
  const scaled = Math.round(n * 100);
  const neg = scaled < 0;
  const s = neg ? -scaled : scaled;
  const whole = Math.trunc(s / 100);
  const frac = s % 100;
  const fracs = frac < 10 ? `0${frac}` : String(frac);
  return `${neg ? "-" : ""}${whole}.${fracs}`;
}

function paintMajor(raw: unknown, mark: string): string {
  const str = text(raw);
  const n = str.trim() === "" ? Number.NaN : Number(str);
  if (!Number.isFinite(n)) return str;
  const scaled = Math.round(Math.abs(n) * 100);
  if (n > 0 && scaled === 0) return `<${mark}0.01`;
  if (n < 0) return `-${mark}${fixed2(Math.abs(n))}`;
  return `${mark}${fixed2(n)}`;
}

function paintBalance(view: unknown): string {
  if (!view || typeof view !== "object") return "";
  const v = asDict(view);
  const currency = asDict(v.currency);
  const mark = text(currency.symbol);
  const code = text(currency.code);
  const body = paintMajor(v.balance, mark);
  if (mark === "") {
    return code === "" ? body : `${body} ${code}`;
  }
  return body;
}

function numberOrNull(x: unknown): number | null {
  if (typeof x === "number") return Number.isFinite(x) ? x : null;
  const s = text(x).trim();
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function remainingPercent(remaining: unknown): string {
  const n = numberOrNull(remaining);
  if (n === null) return "";
  return `${Math.round(Math.max(0, Math.min(100, n)))}%`;
}

function countWord(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

function hoursPhrase(h: number): string {
  return h >= 24 ? countWord(Math.trunc(h / 24), "day") : countWord(h, "hour");
}

function paintReset(sec: unknown): string {
  const n = numberOrNull(sec);
  if (n === null) return "";
  const s = Math.max(0, Math.round(n));
  const mins = s === 0 ? 0 : Math.max(1, Math.trunc((s + 30) / 60));
  if (mins === 0) return "";
  if (mins < 60) return countWord(mins, "minute");
  if (mins < 1440) {
    const h = Math.trunc(mins / 60);
    const m = mins % 60;
    if (m === 0 || m === 1) return hoursPhrase(h);
    if (m === 59) return hoursPhrase(h + 1);
    return `${countWord(h, "hour")} and ${countWord(m, "minute")}`;
  }
  const d = Math.trunc(mins / 1440);
  const h = Math.trunc((mins % 1440) / 60);
  return h === 0 ? countWord(d, "day") : `${countWord(d, "day")} and ${countWord(h, "hour")}`;
}

function paintWindow(w: Record<string, unknown>): string {
  const left = remainingPercent(w.remainingPercent);
  const until = paintReset(w.resetInSec);
  if (left === "") return "";
  return until === "" ? left : `${left} left for ${until}`;
}

function paintWindows(detail: unknown): string {
  return asList(asDict(detail).windows)
    .map((row) => paintWindow(asDict(row)))
    .filter((s) => s !== "")
    .join(" · ");
}

function paintAccountAnnotation(account: unknown): string {
  if (!account || typeof account !== "object") return "";
  const acc = asDict(account);
  return [paintBalance(acc.balance), paintWindows(acc.balanceDetail)].filter((s) => s !== "").join(" · ");
}

function oidcWho(live: Record<string, unknown>): string {
  const id = asDict(live.identity);
  const who = text(id.displayName);
  return who === "" ? text(id.email) : who;
}

function identityPresent(live: Record<string, unknown>): boolean {
  const id = asDict(live.identity);
  return text(id.displayName) !== "" || text(id.email) !== "" || text(id.plan) !== "";
}

function connectionUrl(c: UiConnectionLike): string {
  const cfg = asDict(c.configuration);
  return text(cfg.baseUrl);
}

function connectionTitle(c: UiConnectionLike): string {
  const live = text(liveOf(c).catalogName);
  if (live !== "") return live;
  return c.name && c.name !== "" ? c.name : c.id;
}

function needsAuth(c: UiConnectionLike, row?: ConnectionRow): boolean {
  return row?.status === "needs-auth" || text(liveOf(c).auth) === "needs-auth";
}

function connectionFailed(c: UiConnectionLike, row?: ConnectionRow): boolean {
  return row?.status === "failed" || c.issue === "failed";
}

function connectionError(c: UiConnectionLike, row?: ConnectionRow): string {
  const rowErr = text(row?.error).trim();
  if (rowErr !== "") return rowErr;
  const modelsErr = text(row?.modelsError).trim();
  if (modelsErr !== "") return modelsErr;
  return text(c.error);
}

function authLine(s: string): boolean {
  return /(?<!\d)(?:401|403)(?!\d)/.test(s);
}

function lastUsedModel(c: UiConnectionLike, kernel: UiKernelLike, session?: SessionRoot): string {
  if (session?.lastUsedConnectionModel[c.id] !== undefined) {
    return session.lastUsedConnectionModel[c.id]!;
  }
  return kernel.lastUsedConnectionModel[c.id] ?? "";
}

export function connectChoices(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): readonly UiNode[] {
  const rowsById = rowMapOf(connectionRows);
  const promptDrivers = Object.values(kernel.drivers).filter((d) => d.abilityClaim.includes("completion"));
  const connections = Object.values(kernel.connections);
  const usedConnections = connections.filter((c) => driverCan(c.driver).includes("completion"));
  const usedDrivers = new Set(usedConnections.map((c) => c.driver).filter((d): d is UiDriverLike => Boolean(d)));

  const connectionNode = (c: UiConnectionLike): UiNode => {
    const row = rowsById.get(c.id);
    const err = connectionError(c, row);
    const live = liveOf(c);
    const isFailed = connectionFailed(c, row) && err !== "";
    const authNeeded = needsAuth(c, row);
    const description =
      isFailed && authLine(err)
        ? "The key was refused. Reconnect."
        : isFailed
          ? err
          : authNeeded
            ? "needs auth — reconnect"
            : oidcWho(live) !== ""
              ? oidcWho(live)
              : text(live.keyMask) !== ""
                ? text(live.keyMask)
                : identityPresent(live)
                  ? planCaption(connectionTitle(c), asDict(live.identity))
                  : "";
    const annotation =
      connectionFailed(c, row) || authNeeded ? "" : live.account ? paintAccountAnnotation(live.account) : "";
    const health: UiHealth = connectionFailed(c, row) ? "failed" : authNeeded ? "degraded" : "ok";
    const last = lastUsedModel(c, kernel, session);
    const pick = last === "" ? bestModel(modelsOf(c, row)) : last;
    const action: UiNode[] = [
      uiAction("sessions.patchSettings", {
        params: {
          connectionId: c.id,
          ...(pick === "" ? {} : { model: pick }),
        },
      }),
    ];
    return uiChoice({
      name: connectionTitle(c),
      annotation,
      description,
      healthStatus: health,
      healthAnnotation: err,
      action,
      alternateActions: [
        uiAction("connections.delete", {
          name: "Remove connection",
          hotkey: "control-x",
          params: { connectionId: c.id },
        }),
      ],
    });
  };

  const offerAdoptable = (o: Record<string, unknown>): boolean => o.adoptable === true || o.adoptable === "true";

  const offerUrl = (o: Record<string, unknown>): string => text(asDict(o.settings).baseUrl);

  const offerMatchesConnection = (o: Record<string, unknown>, c: UiConnectionLike): boolean => {
    const oname = text(o.name);
    const ourl = offerUrl(o);
    if (ourl === "") return false;
    return (oname !== "" && oname === c.name) || ourl === connectionUrl(c);
  };

  const offerAdopted = (d: UiDriverLike, o: Record<string, unknown>, wires: readonly UiConnectionLike[]): boolean =>
    wires.some((c) => c.driver?.name === d.name && offerMatchesConnection(o, c));

  const offerNode = (d: UiDriverLike, o: Record<string, unknown>): UiNode => {
    const name = text(o.name);
    const description = text(o.description);
    if (offerAdoptable(o)) {
      return uiChoice({
        name,
        description,
        action: [
          uiAction("connections.create", {
            params: {
              source: { kind: "driver", driver: d.name },
              name,
              settings: asDict(o.settings),
            },
          }),
        ],
      });
    }
    return uiChoice({ name, description });
  };

  const driverOffers = (d: UiDriverLike): readonly Record<string, unknown>[] => [...d.offers].map((o) => asDict(o));

  const offerRows = promptDrivers.flatMap((d) =>
    driverOffers(d)
      .filter((o) => !offerAdopted(d, o, connections))
      .map((o) => offerNode(d, o)),
  );

  const unusedDrivers = promptDrivers.filter((d) => !usedDrivers.has(d) && driverOffers(d).length === 0);

  const unusedDriverNode = (d: UiDriverLike): UiNode => {
    const name = d.name || "";
    const description = d.description || "";
    if ((d.multiplicity || "") === "add-by-default") {
      return uiChoice({
        name,
        description,
        action: [
          uiAction("connections.create", {
            params: { source: { kind: "driver", driver: name }, name },
          }),
        ],
      });
    }
    return uiChoice({ name, description });
  };

  return [...usedConnections.map(connectionNode), ...offerRows, ...unusedDrivers.map(unusedDriverNode)];
}

export function buildConnectSurface(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): UiNode {
  return uiChoice({ choices: connectChoices(kernel, session, connectionRows) });
}

export function modelChoices(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): readonly UiNode[] {
  const rowsById = rowMapOf(connectionRows);
  const connections = Object.values(kernel.connections).filter((c) => driverCan(c.driver).includes("completion"));
  const ordered = [
    ...connections.filter((c) => modelsOf(c, rowsById.get(c.id)).length < 20),
    ...connections.filter((c) => modelsOf(c, rowsById.get(c.id)).length >= 20),
  ];
  const activeModel = session?.kvs.model ?? "";
  return ordered.flatMap((c) =>
    modelsOf(c, rowsById.get(c.id)).map((mid) =>
      uiChoice({
        name: mid,
        description: mid === activeModel ? `${c.id} · current` : c.id,
        action: [uiAction("sessions.patchSettings", { params: { connectionId: c.id, model: mid } })],
      }),
    ),
  );
}

export function buildModelSurface(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): UiNode {
  return uiChoice({
    action: [uiAction("sessions.patchSettings", { name: "Set model", params: { model: "" } })],
    choices: modelChoices(kernel, session, connectionRows),
  });
}

export function effortChoices(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): readonly UiNode[] {
  const rowsById = rowMapOf(connectionRows);
  const connectionId = text(session?.kvs.connection ?? kernel.kvs.connection).trim();
  const model = text(session?.kvs.model ?? kernel.kvs.model).trim();
  const conn = connectionId === "" ? undefined : kernel.connections[connectionId];
  const row = connectionId === "" ? undefined : rowsById.get(connectionId);
  const baseUrl = conn ? connectionUrl(conn) : "";
  const capRaw = conn && model !== "" ? modelCapabilitiesOf(conn, row)[model] : undefined;
  const cap = asDict(capRaw);
  const rawEfforts = Array.isArray(cap.reasoningEfforts)
    ? cap.reasoningEfforts
        .map((item) => reasoningEffortOf(item))
        .filter((item): item is ReasoningEffort => item !== null)
    : undefined;
  const hint: ReasoningProfileHint = {
    supportsReasoning: typeof cap.supportsReasoning === "boolean" ? cap.supportsReasoning : undefined,
    reasoningEfforts: rawEfforts,
    baseUrl,
  };
  const profile = reasoningProfileFor(model, hint);
  const efforts: readonly ReasoningEffort[] =
    profile.supportsReasoning && profile.supportedEfforts.length > 0 ? profile.supportedEfforts : REASONING_EFFORTS;
  const kvEffort = reasoningEffortOf(session?.kvs.reasoningEffort ?? kernel.kvs.reasoningEffort);
  const agentEffort = reasoningEffortOf(session?.agent.spec.reasoningEffort);
  const effectiveCurrent = kvEffort ?? agentEffort ?? null;
  const hasWarmTrajectory = session?.head != null;
  const options: readonly ("" | ReasoningEffort)[] = ["", ...efforts];

  return options.map((effort) => {
    const name = effort === "" ? "default" : formatReasoningEffortLabel(effort);
    const isCurrent = effort === "" ? kvEffort === null : kvEffort === effort;
    const targetEffective = effort === "" ? agentEffort : effort;
    const impact = willEffortSwitchDropCache(profile, effectiveCurrent, targetEffective, hasWarmTrajectory);
    const statusTags: string[] = [];
    if (isCurrent) {
      statusTags.push("current");
    } else if (impact !== "preserve") {
      statusTags.push(impact === "drops-messages" ? "drops message cache" : "drops cache");
    }
    const descParts: string[] = [];
    if (effort === "" && agentEffort !== null) {
      descParts.push(`default (${formatReasoningEffortLabel(agentEffort)})`);
    }
    descParts.push(...statusTags);
    return uiChoice({
      name,
      description: descParts.join(" · "),
      annotation: statusTags.join(" · "),
      action: [
        uiAction("sessions.patchSettings", {
          params: { reasoningEffort: effort === "" ? null : effort },
        }),
      ],
    });
  });
}

export function buildEffortSurface(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): UiNode {
  return uiChoice({
    action: [
      uiAction("sessions.patchSettings", {
        name: "Set reasoning effort",
        params: { reasoningEffort: "" },
      }),
    ],
    choices: effortChoices(kernel, session, connectionRows),
  });
}

export function mcpConnectionChoices(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): readonly UiNode[] {
  const rowsById = rowMapOf(connectionRows);
  const connections = Object.values(kernel.connections).filter((c) => driverCan(c.driver).includes("mcp"));
  return connections.map((c) => {
    const row = rowsById.get(c.id);
    const live = liveOf(c);
    const tools = live.tools;
    const n = row !== undefined ? row.toolCount : tools == null ? 0 : asList(tools).length;
    const sessionDisabledKey = `mcp-disabled:${c.id}`;
    const sessionDisabled = (session?.kvs[sessionDisabledKey] ?? "") !== "";
    const kernelDisabled = row !== undefined ? !row.enabled : asDict(c.configuration).enabled === false;
    const authNeeded = needsAuth(c, row);
    const isFailed = connectionFailed(c, row);
    const ready = row !== undefined ? row.status === "ready" : text(c.readyState) === "ready";
    const health: UiHealth = isFailed ? "failed" : authNeeded || (ready && n === 0) ? "degraded" : "ok";
    const err = connectionError(c, row);
    const description =
      isFailed && err !== ""
        ? err
        : authNeeded
          ? "needs auth"
          : sessionDisabled
            ? "disabled (this session)"
            : kernelDisabled
              ? "disabled"
              : ready && n === 0
                ? "ready · 0 tools"
                : "";
    const annotation =
      n === 0 || isFailed || authNeeded || sessionDisabled || kernelDisabled ? "" : n === 1 ? "1 tool" : `${n} tools`;
    const disableAction = uiAction("sessions.patchSettings", {
      name: sessionDisabled ? "Enable this session" : "Disable this session",
      params: { disabledMcpConnections: { [c.id]: !sessionDisabled } },
    });
    const alternateActions: UiNode[] = [
      disableAction,
      ...(authNeeded
        ? [
            uiAction("connections.startAuth", { name: "Authenticate", params: { connectionId: c.id } }),
            uiAction("connections.logout", { name: "Clear auth", params: { connectionId: c.id } }),
          ]
        : []),
      uiAction("connections.delete", {
        name: "Remove connection",
        hotkey: "control-x",
        params: { connectionId: c.id },
      }),
    ];
    return uiChoice({
      name: c.name && c.name !== "" ? c.name : c.id,
      annotation,
      description,
      healthStatus: health,
      healthAnnotation: err,
      alternateActions,
    });
  });
}

export function buildMcpSurface(
  kernel: UiKernelLike,
  session?: SessionRoot,
  connectionRows?: readonly ConnectionRow[],
): UiNode {
  const addRow = uiChoice({
    name: "Add MCP",
    description: "Paste an https:// URL or a stdio command",
    action: [uiAction("connections.create", { name: "Add MCP", params: { source: { kind: "mcp" } } })],
  });
  return uiChoice({
    action: [uiAction("connections.create", { name: "Add MCP", params: { source: { kind: "mcp", input: "" } } })],
    alternateActions: [
      uiAction("connections.create", {
        name: "Add MCP",
        hotkey: "control-n",
        params: { source: { kind: "mcp", input: "" } },
      }),
    ],
    choices: [...mcpConnectionChoices(kernel, session, connectionRows), addRow],
  });
}

export const DEFAULT_PLUGIN_CATALOG = [
  {
    pluginName: "tasks",
    npmName: "@inhuman.tools/plugin-tasks",
    alias: ["todos"],
    description: "Session notebook pages with a frozen exam, and project promotion of an accepted task.",
  },
  {
    pluginName: "fusion",
    npmName: "@inhuman.tools/plugin-fusion",
    alias: ["plan"],
    description: "Session planner. One round-end note fuses the plan with a granted memory read.",
  },
  {
    pluginName: "goal",
    npmName: "@inhuman.tools/plugin-goal",
    alias: ["goal", "goals"],
    description: "Single-session goal. The foreground hook continues it. /goal is a command file.",
  },
  {
    pluginName: "offload-tingle",
    npmName: "@inhuman.tools/plugin-offload-tingle",
    alias: ["memory"],
    description: "Cited project memory. Writer commits; scout searches. SQLite is an optional adapter.",
  },
] as const;

export function pluginChoices(kernel: UiKernelLike): readonly UiNode[] {
  const installed = Object.values(kernel.plugins ?? {});
  const installedNames = new Set<string>();
  const installedNpm = new Set<string>();
  const rows: UiNode[] = installed.map((plugin) => {
    const name = plugin.pluginName.trim() !== "" ? plugin.pluginName.trim() : (plugin.id ?? "");
    installedNames.add(name);
    if (plugin.sourceNpm.trim() !== "") installedNpm.add(plugin.sourceNpm.trim());
    const seed = DEFAULT_PLUGIN_CATALOG.find((item) => item.pluginName === name || item.npmName === plugin.sourceNpm);
    const problem = text(plugin.problem).trim();
    const health: UiHealth = problem !== "" ? "failed" : !plugin.enabled ? "degraded" : "ok";
    const tags: string[] = [];
    if (plugin.sourceVersion.trim() !== "") tags.push(plugin.sourceVersion.trim());
    if (!plugin.enabled) tags.push("disabled");
    else if (!plugin.foreground) tags.push("background only");
    const annotation = tags.join(" · ");
    const description =
      problem !== ""
        ? problem
        : plugin.description.trim() !== ""
          ? plugin.description.trim()
          : (seed?.description ?? plugin.sourceNpm.trim());
    const toggleEnabled = uiAction("plugins.patch", {
      name: plugin.enabled ? "Disable plugin" : "Enable plugin",
      params: { plugin: name, enabled: !plugin.enabled },
    });
    const toggleForeground = uiAction("plugins.patch", {
      name: plugin.foreground ? "Disable foreground" : "Enable foreground",
      hotkey: "control-f",
      params: { plugin: name, foreground: !plugin.foreground },
    });
    const removePlugin = uiAction("plugins.remove", {
      name: "Remove plugin",
      hotkey: "control-x",
      params: { plugin: name },
    });
    return uiChoice({
      name,
      alias: seed?.alias ?? [],
      annotation,
      description,
      healthStatus: health,
      healthAnnotation: problem,
      action: [toggleEnabled],
      alternateActions: [toggleForeground, removePlugin],
    });
  });
  for (const seed of DEFAULT_PLUGIN_CATALOG) {
    if (installedNames.has(seed.pluginName) || installedNpm.has(seed.npmName)) continue;
    rows.push(
      uiChoice({
        name: seed.pluginName,
        alias: seed.alias,
        annotation: "not installed",
        description: seed.description,
        healthStatus: "degraded",
        action: [
          uiAction("plugins.install", {
            name: "Install plugin",
            params: { spec: seed.npmName },
          }),
        ],
      }),
    );
  }
  return rows;
}

export function buildPluginsSurface(kernel: UiKernelLike): UiNode {
  const installRow = uiChoice({
    name: "Install plugin",
    description: "Install an npm package, path, or file: URL",
    action: [uiAction("plugins.install", { name: "Install plugin" })],
  });
  return uiChoice({
    action: [uiAction("plugins.install", { name: "Install plugin", params: { spec: "" } })],
    alternateActions: [
      uiAction("plugins.install", { name: "Install plugin", hotkey: "control-n", params: { spec: "" } }),
    ],
    choices: [...pluginChoices(kernel), installRow],
  });
}

export function buildCompactSurface(): UiNode {
  return uiChoice({
    action: [uiAction("sessions.compact", { params: { focus: "" } })],
  });
}

function goalStatusLine(reply: unknown): string {
  if (reply == null || typeof reply !== "object") return "";
  const r = asDict(reply);
  if (!r.ok) return text(r.error);
  const goal = asDict(r.value);
  if (goal.status === "none") return "no goal";
  return `${text(goal.status)} · ${String(goal.loops ?? 0)} loops left · ${text(goal.text)}`;
}

function planStatusLine(reply: unknown): string {
  if (reply == null || typeof reply !== "object") return "";
  const r = asDict(reply);
  if (!r.ok) return text(r.error);
  const plan = asDict(r.value);
  if (plan.status === "none") return "no plan";
  return `${text(plan.status)} · ${String(plan.steps ?? 0)} steps left · ${text(plan.text)}`;
}

function applyPluginStatusChoice(choices: readonly UiNode[], description: string): readonly UiNode[] {
  return choices.map((choice) =>
    choice.name === "status"
      ? new UiNode(
          choice.name,
          description,
          choice.aliases,
          choice.health,
          choice.healthAnnotation,
          choice.hotkey,
          choice.action,
          choice.alternateActions,
          choice.choices,
          choice.op,
          choice.params,
          choice.secret,
          choice.annotation,
        )
      : choice,
  );
}

function normalizeKvSettingAction(
  op: "kv/set" | "kv/clear",
  rawParams: Readonly<Record<string, unknown>>,
): { readonly op: string; readonly params: Record<string, unknown> } {
  const key = text(rawParams.key).trim();
  const clear = op === "kv/clear";
  const value = typeof rawParams.value === "string" ? rawParams.value : "";
  const scope = rawParams.scope === "kernel" || rawParams.scope === "project" ? rawParams.scope : "session";

  if (scope === "kernel") {
    const patch: Record<string, unknown> = {};
    switch (key) {
      case "model":
        patch.defaultModel = clear || value === "" ? null : value;
        break;
      case "connection":
        patch.defaultConnectionId = clear || value === "" ? null : value;
        break;
      case "reasoningEffort":
        patch.defaultReasoningEffort = clear || value === "" ? null : value;
        break;
      case "context":
        patch.defaultContext = clear || value === "" ? null : value;
        break;
      default:
        break;
    }
    return { op: "kernel.patchConfig", params: patch };
  }

  if (scope === "project") {
    const patch: Record<string, unknown> = {};
    switch (key) {
      case "model":
        patch.model = clear || value === "" ? null : value;
        break;
      case "connection":
        patch.connectionId = clear || value === "" ? null : value;
        break;
      case "reasoningEffort":
        patch.reasoningEffort = clear || value === "" ? null : value;
        break;
      case "context":
        patch.context = clear || value === "" ? null : value;
        break;
      case "mode":
        patch.mode = clear || value === "" ? null : value;
        break;
      default:
        break;
    }
    return { op: "projects.patch", params: patch };
  }

  const patch: Record<string, unknown> = {};
  switch (key) {
    case "connection":
      patch.connectionId = clear ? null : value;
      break;
    case "model":
      patch.model = clear ? null : value;
      break;
    case "reasoningEffort":
      patch.reasoningEffort = clear ? null : value;
      break;
    case "context":
      patch.context = clear ? null : value;
      break;
    case "mode":
      patch.mode = clear ? null : value;
      break;
    default:
      if (key.startsWith("mcp-disabled:")) {
        const connectionId = key.slice("mcp-disabled:".length);
        if (connectionId !== "") patch.disabledMcpConnections = { [connectionId]: !clear };
      }
      break;
  }
  return { op: "sessions.patchSettings", params: patch };
}

function normalizeCommandAction(def: Extract<UiCommandDef, { kind: "action" }>): UiNode {
  const rawParams = def.params ?? {};
  const meta: Omit<UiActionInput, "params"> = {
    name: def.name ?? def.op,
    description: def.description,
    hotkey: def.hotkey,
    alias: def.alias,
  };
  switch (def.op) {
    case "kv/set":
    case "kv/clear": {
      const normalized = normalizeKvSettingAction(def.op, rawParams);
      return uiAction(normalized.op, { ...meta, params: normalized.params });
    }
    case "plugin/method":
      return uiAction("plugins.invoke", {
        ...meta,
        params: {
          plugin: rawParams.plugin,
          action: rawParams.method,
          ...(rawParams.args === undefined ? {} : { args: rawParams.args }),
          ...(rawParams.field === undefined ? {} : { field: rawParams.field }),
          ...(rawParams.input === undefined ? {} : { input: rawParams.input }),
        },
      });
    case "compact":
      return uiAction("sessions.compact", { ...meta, params: rawParams });
    case "connect/adopt":
      return uiAction("connections.create", {
        ...meta,
        params: {
          source: { kind: "driver", driver: text(rawParams.driver) },
          ...(rawParams.name === undefined ? {} : { name: rawParams.name }),
          ...(rawParams.settings === undefined ? {} : { settings: rawParams.settings }),
        },
      });
    case "connect/drop":
      return uiAction("connections.delete", {
        ...meta,
        params: { connectionId: text(rawParams.id) },
      });
    case "connect/login":
      return uiAction("connections.startAuth", {
        ...meta,
        params: { connectionId: text(rawParams.id) },
      });
    case "connect/logout":
      return uiAction("connections.logout", {
        ...meta,
        params: { connectionId: text(rawParams.id) },
      });
    case "mcp-server/adopt":
      return uiAction("connections.create", {
        ...meta,
        params: {
          source: {
            kind: "mcp",
            ...(typeof rawParams.input === "string" ? { input: rawParams.input } : {}),
          },
          ...(rawParams.name === undefined ? {} : { name: rawParams.name }),
          ...(rawParams.settings === undefined ? {} : { settings: rawParams.settings }),
        },
      });
    case "plugin/install":
      return uiAction("plugins.install", { ...meta, params: rawParams });
    case "plugin/set":
      return uiAction("plugins.patch", {
        ...meta,
        params: {
          plugin: text(rawParams.name ?? rawParams.plugin),
          ...(rawParams.enabled === undefined ? {} : { enabled: rawParams.enabled }),
          ...(rawParams.foreground === undefined ? {} : { foreground: rawParams.foreground }),
        },
      });
    case "plugin/remove":
      return uiAction("plugins.remove", {
        ...meta,
        params: { plugin: text(rawParams.name ?? rawParams.plugin) },
      });
    default:
      return uiAction(def.op, { ...meta, params: rawParams });
  }
}

// ---------------------------------------------------------------------------
// Static JSON command reader (no Scheme interpreter)
// ---------------------------------------------------------------------------

export function evalUiDef(def: UiCommandDef, config: UiEvalConfig = {}): UiNode {
  switch (def.kind) {
    case "choice": {
      let choices: readonly UiNode[] = (def.choices ?? []).map((item) => evalUiDef(item, config));
      let action: readonly UiNode[] = (def.action ?? []).map((item) => evalUiDef(item, config));
      const context = def.context;
      if (context === "connect" && config.kernel !== undefined) {
        choices = [...connectChoices(config.kernel, config.session, config.connectionRows), ...choices];
      } else if (context === "model" && config.kernel !== undefined) {
        const surface = buildModelSurface(config.kernel, config.session, config.connectionRows);
        choices = [...surface.choices, ...choices];
        if (action.length === 0) action = surface.action;
      } else if (context === "effort" && config.kernel !== undefined) {
        const surface = buildEffortSurface(config.kernel, config.session, config.connectionRows);
        choices = [...surface.choices, ...choices];
        if (action.length === 0) action = surface.action;
      } else if (context === "mcp" && config.kernel !== undefined) {
        choices = [...mcpConnectionChoices(config.kernel, config.session, config.connectionRows), ...choices];
      } else if (context === "plugins" && config.kernel !== undefined) {
        choices = [...pluginChoices(config.kernel), ...choices];
      } else if (context === "goal") {
        const reply = config.invokePlugin?.("goal", "get", {});
        choices = applyPluginStatusChoice(choices, goalStatusLine(reply));
      } else if (context === "plan") {
        const reply = config.invokePlugin?.("fusion", "get", {});
        choices = applyPluginStatusChoice(choices, planStatusLine(reply));
      }
      return uiChoice({
        name: def.name,
        description: def.description,
        annotation: def.annotation,
        alias: def.alias,
        healthStatus: def.healthStatus,
        healthAnnotation: def.healthAnnotation,
        hotkey: def.hotkey,
        action,
        alternateActions: (def.alternateActions ?? []).map((item) => evalUiDef(item, config)),
        choices,
        secret: def.secret,
      });
    }
    case "action":
      return normalizeCommandAction(def);
  }
}

export function evalUiSurface(source: string, config: UiEvalConfig = {}): UiNode | undefined {
  const def = parseUiCommandDef(source);
  if (def === null) return undefined;
  return evalUiDef(def, config);
}

export async function evalUiSurfaceAsync(source: string, config: UiEvalConfig = {}): Promise<UiNode | undefined> {
  const def = parseUiCommandDef(source);
  if (def === null) return undefined;
  if (
    config.invokePlugin !== undefined &&
    def.kind === "choice" &&
    (def.context === "goal" || def.context === "plan")
  ) {
    const plugin = def.context === "goal" ? "goal" : "fusion";
    const reply = await config.invokePlugin(plugin, "get", {});
    return evalUiDef(def, {
      ...config,
      invokePlugin: () => reply,
    });
  }
  return evalUiDef(def, config);
}
