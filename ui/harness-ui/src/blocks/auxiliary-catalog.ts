/**
 * Browser-safe committed MTEB v2 + `Giga-Embeddings-0826` + `FRIDA-Decisions-V2`
 * recommendation catalog and onboarding stage resolver (zero Node imports).
 */
import type { AdoptedSource, DriverSource } from "./providers.js";

export const AUX_GIB = 1024 * 1024 * 1024;
export const AUX_MIN_FREE_DISK_GIB = 4;

export type BrowserRamTier = "32b" | "8b" | "2b";

export interface BrowserEmbeddingModelOption {
  readonly id: string;
  readonly label: string;
  readonly paramsLabel: string;
  readonly estimatedGb: number;
  readonly benchmarkName: string;
  readonly benchmarkScore: number;
}

export interface BrowserDecisionModelOption {
  readonly id: string;
  readonly label: string;
  readonly paramsLabel: string;
  readonly estimatedGb: number;
  readonly summary: string;
}

export interface BrowserEmbeddingRecommendation {
  readonly tier: BrowserRamTier;
  readonly locale: string;
  readonly hasRegionalBoard: boolean;
  readonly selected: BrowserEmbeddingModelOption;
  readonly regional: BrowserEmbeddingModelOption;
  readonly global: BrowserEmbeddingModelOption;
  /** Subtitle keeping BOTH regional and global recommendations visible. */
  readonly caption: string;
}

const EMBED_MODELS = {
  harrier27b: {
    id: "microsoft/harrier-oss-v1-27b",
    label: "Harrier OSS v1 27B",
    paramsLabel: "27B",
    estimatedGb: 54.2,
    benchmarkName: "MTEB(Multilingual, v2)",
    benchmarkScore: 74.27,
  },
  qwen8b: {
    id: "Qwen/Qwen3-Embedding-8B",
    label: "Qwen3 Embedding 8B",
    paramsLabel: "8B",
    estimatedGb: 15.2,
    benchmarkName: "MTEB(Multilingual, v2)",
    benchmarkScore: 70.58,
  },
  harrier06b: {
    id: "microsoft/harrier-oss-v1-0.6b",
    label: "Harrier OSS v1 0.6B",
    paramsLabel: "0.6B",
    estimatedGb: 1.3,
    benchmarkName: "MTEB(Multilingual, v2)",
    benchmarkScore: 69,
  },
  giga10b: {
    id: "ai-sage/Giga-Embeddings-instruct-10B-A1.8B-0826",
    label: "Giga-Embeddings-instruct 10B-A1.8B (0826)",
    paramsLabel: "10B (1.8B active)",
    estimatedGb: 20.5,
    benchmarkName: "ruMTEB",
    benchmarkScore: 74.98,
  },
  giga3b: {
    id: "ai-sage/Giga-Embeddings-instruct-3B-0826",
    label: "Giga-Embeddings-instruct 3B (0826)",
    paramsLabel: "3.2B",
    estimatedGb: 6.5,
    benchmarkName: "ruMTEB",
    benchmarkScore: 74.56,
  },
  giga480m: {
    id: "ai-sage/Giga-Embeddings-instruct-480M-0826",
    label: "Giga-Embeddings-instruct 480M (0826)",
    paramsLabel: "480M",
    estimatedGb: 1.05,
    benchmarkName: "ruMTEB",
    benchmarkScore: 70.98,
  },
  qwen4b: {
    id: "Qwen/Qwen3-Embedding-4B",
    label: "Qwen3 Embedding 4B",
    paramsLabel: "4B",
    estimatedGb: 8.1,
    benchmarkName: "CMTEB",
    benchmarkScore: 72.27,
  },
  qwen06b: {
    id: "Qwen/Qwen3-Embedding-0.6B",
    label: "Qwen3 Embedding 0.6B",
    paramsLabel: "0.6B",
    estimatedGb: 1.25,
    benchmarkName: "CMTEB",
    benchmarkScore: 66.33,
  },
} as const satisfies Record<string, BrowserEmbeddingModelOption>;

const GLOBAL_TRIPLE: Readonly<Record<BrowserRamTier, BrowserEmbeddingModelOption>> = {
  "32b": EMBED_MODELS.harrier27b,
  "8b": EMBED_MODELS.qwen8b,
  "2b": EMBED_MODELS.harrier06b,
};

const REGIONAL_TRIPLES: Readonly<Record<string, Readonly<Record<BrowserRamTier, BrowserEmbeddingModelOption>>>> = {
  ru: { "32b": EMBED_MODELS.giga10b, "8b": EMBED_MODELS.giga3b, "2b": EMBED_MODELS.giga480m },
  en: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "MTEB(eng, v2)", benchmarkScore: 71.82 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "MTEB(eng, v2)", benchmarkScore: 75.22 },
    "2b": { ...EMBED_MODELS.harrier06b, benchmarkName: "MTEB(eng, v2)", benchmarkScore: 70.64 },
  },
  zh: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "CMTEB", benchmarkScore: 74.1 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "CMTEB", benchmarkScore: 73.84 },
    "2b": EMBED_MODELS.qwen06b,
  },
  fr: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "MTEB(fra, v1)", benchmarkScore: 73.5 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "MTEB(fra, v1)", benchmarkScore: 72.9 },
    "2b": { ...EMBED_MODELS.harrier06b, benchmarkName: "MTEB(fra, v1)", benchmarkScore: 68.4 },
  },
  de: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "MTEB(deu, v1)", benchmarkScore: 72.4 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "MTEB(deu, v1)", benchmarkScore: 71.8 },
    "2b": { ...EMBED_MODELS.harrier06b, benchmarkName: "MTEB(deu, v1)", benchmarkScore: 67.1 },
  },
  es: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "MTEB(esp, v1)", benchmarkScore: 73.1 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "MTEB(esp, v1)", benchmarkScore: 72.5 },
    "2b": { ...EMBED_MODELS.harrier06b, benchmarkName: "MTEB(esp, v1)", benchmarkScore: 68.2 },
  },
  ja: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "JMTEB", benchmarkScore: 76.2 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "JMTEB", benchmarkScore: 75.94 },
    "2b": { ...EMBED_MODELS.qwen06b, benchmarkName: "JMTEB", benchmarkScore: 71.1 },
  },
  ko: {
    "32b": { ...EMBED_MODELS.harrier27b, benchmarkName: "KMTEB", benchmarkScore: 71.8 },
    "8b": { ...EMBED_MODELS.qwen8b, benchmarkName: "KMTEB", benchmarkScore: 71.2 },
    "2b": { ...EMBED_MODELS.qwen06b, benchmarkName: "KMTEB", benchmarkScore: 66.5 },
  },
};

export const BROWSER_DECISION_OPTIONS: Readonly<Record<"32b" | "compact", BrowserDecisionModelOption>> = {
  "32b": {
    id: "ai-forever/FRIDA-Decisions-V2-28B-A2.5B",
    label: "FRIDA Decisions V2 28B-A2.5B",
    paramsLabel: "28B MoE (2.5B active)",
    estimatedGb: 56.5,
    summary: "Calibrated probability scorer for auto-policy, binary/choice decisions & reranking (128GB+ RAM).",
  },
  compact: {
    id: "ai-forever/FRIDA-Decisions-V2-1.8B",
    label: "FRIDA Decisions V2 1.8B",
    paramsLabel: "1.8B",
    estimatedGb: 3.8,
    summary: "Compact calibrated probability scorer for auto-policy, choice decisions & reranking (<128GB RAM).",
  },
};

export function resolveBrowserRamTier(estimatedRamGb?: number): BrowserRamTier {
  const gb =
    estimatedRamGb ??
    (typeof navigator !== "undefined" && "deviceMemory" in navigator && typeof navigator.deviceMemory === "number"
      ? navigator.deviceMemory
      : 32);
  if (gb >= 128) return "32b";
  if (gb >= 48) return "8b";
  return "2b";
}

export function detectBrowserLocale(override?: string): string {
  const raw =
    override?.trim() ||
    (typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : "") ||
    "en";
  return raw.replace(/[.@].*$/, "").replaceAll("_", "-");
}

export function recommendBrowserEmbeddingModels(options?: {
  readonly locale?: string;
  readonly ramGb?: number;
}): BrowserEmbeddingRecommendation {
  const locale = detectBrowserLocale(options?.locale);
  const lang = locale.split("-")[0]?.toLowerCase() ?? "en";
  const tier = resolveBrowserRamTier(options?.ramGb);
  const globalPick = GLOBAL_TRIPLE[tier];
  const regionalTriple = REGIONAL_TRIPLES[lang];
  const hasRegionalBoard = regionalTriple !== undefined;
  const regionalPick = regionalTriple?.[tier] ?? globalPick;
  const tierText = tier === "32b" ? "<32B (128GB+)" : tier === "8b" ? "<8B (48GB+)" : "<2B (<48GB)";
  const caption = hasRegionalBoard
    ? `Tier ${tierText} · Regional (${locale} — ${regionalPick.benchmarkName}): ${regionalPick.id} · Global (${globalPick.benchmarkName}): ${globalPick.id}`
    : `Tier ${tierText} · Global (${globalPick.benchmarkName}): ${globalPick.id} (no regional MTEB board for "${locale}")`;

  return {
    tier,
    locale,
    hasRegionalBoard,
    selected: regionalPick,
    regional: regionalPick,
    global: globalPick,
    caption,
  };
}

export function recommendBrowserDecisionModel(ramGb?: number): {
  readonly tier: BrowserRamTier;
  readonly selected: BrowserDecisionModelOption;
  readonly all: readonly BrowserDecisionModelOption[];
} {
  const tier = resolveBrowserRamTier(ramGb);
  const selected = tier === "32b" ? BROWSER_DECISION_OPTIONS["32b"] : BROWSER_DECISION_OPTIONS.compact;
  return {
    tier,
    selected,
    all: [BROWSER_DECISION_OPTIONS.compact, BROWSER_DECISION_OPTIONS["32b"]],
  };
}

export type OnboardingStage = "completion" | "decision" | "embedding" | null;

/**
 * Resolves which stage of the 3-step onboarding wizard is currently active:
 * 1. `"completion"` — no completion connection configured yet.
 * 2. `"decision"` — required Decision / Auto-Policy & Scripts model not yet chosen
 *    (when running against a kernel advertising auxiliary drivers).
 * 3. `"embedding"` — optional Memory Vector Embeddings step before marking `auxiliaryOnboardingDone`.
 */
export function resolveOnboardingStage(
  connections: Readonly<Record<string, AdoptedSource | undefined>> | null | undefined,
  kvs?: Readonly<Record<string, string | undefined>> | null,
  drivers?: Readonly<Record<string, DriverSource | undefined>> | null,
): OnboardingStage {
  const hasCompletion = Object.values(connections ?? {}).some(
    (spec) => spec?.driver?.abilityClaim?.includes("completion") === true,
  );
  if (!hasCompletion) return "completion";

  // Frozen story worlds that do not mount auxiliary drivers stay directly on workspace stage.
  const hasAuxiliaryDrivers = drivers != null && ("auxiliary-api" in drivers || "local-ml" in drivers);
  if (!hasAuxiliaryDrivers) return null;

  if (kvs?.auxiliaryOnboardingDone === "true") return null;

  const decisionConn = (kvs?.decisionConnection ?? kvs?.judgeConnection ?? "").trim();
  const decisionModel = (kvs?.decisionModel ?? kvs?.judgeModel ?? "").trim();
  if (decisionConn === "" || decisionModel === "") {
    return "decision";
  }

  return "embedding";
}
