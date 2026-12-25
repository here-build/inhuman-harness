/**
 * Committed snapshot of open-weights MTEB v2 embedding models and calibrated
 * FRIDA-Decisions v2 models, tiered by system RAM and user locale (`2026-12-02`).
 */

export const CATALOG_SNAPSHOT_DATE = "2026-12-02" as const;

export const GIB = 1024 * 1024 * 1024;
export const RAM_TIER_32B_BYTES = 128 * GIB;
export const RAM_TIER_8B_BYTES = 48 * GIB;

export type HardwareRamTier = "32b" | "8b" | "2b";

export type EmbeddingPromptStyle = "instruct-query" | "frida-v1" | "frida-v2" | "raw";

export type EmbeddingCatalogEntry = {
  readonly id: string;
  readonly label: string;
  readonly paramsBillions: number;
  readonly activeParamsBillions?: number;
  readonly dimensions: number;
  readonly matryoshkaDimensions?: readonly number[];
  readonly maxTokens: number;
  readonly license: string;
  readonly estimatedDownloadBytes: number;
  readonly promptStyle: EmbeddingPromptStyle;
  readonly benchmarkName: string;
  readonly benchmarkScore: number;
};

export type DecisionCatalogEntry = {
  readonly id: string;
  readonly label: string;
  readonly paramsBillions: number;
  readonly activeParamsBillions?: number;
  readonly maxTokens: number;
  readonly multimodalImages: number;
  readonly license: string;
  readonly estimatedDownloadBytes: number;
  readonly summary: string;
};

export type LocaleEmbeddingRecommendation = {
  readonly tier: HardwareRamTier;
  readonly detectedLocale: string;
  readonly matchedRegionKey: string;
  readonly hasRegionalLeaderboard: boolean;
  /** Primary recommendation: regional when available for user's locale, otherwise global. */
  readonly selected: EmbeddingCatalogEntry;
  /** Regional leaderboard winner (same as `global` when locale has no regional MTEB suite). */
  readonly regional: EmbeddingCatalogEntry;
  /** Global `MTEB(Multilingual, v2)` winner for this RAM tier — always kept in caption. */
  readonly global: EmbeddingCatalogEntry;
  /** Human-readable subtitle preserving both regional and global recommendations. */
  readonly caption: string;
};

export function resolveHardwareRamTier(totalMemBytes: number): HardwareRamTier {
  if (totalMemBytes >= RAM_TIER_32B_BYTES) return "32b";
  if (totalMemBytes >= RAM_TIER_8B_BYTES) return "8b";
  return "2b";
}

const MODELS = {
  harrier27b: {
    id: "microsoft/harrier-oss-v1-27b",
    label: "Harrier OSS v1 27B",
    paramsBillions: 27,
    dimensions: 5376,
    maxTokens: 32_768,
    license: "MIT",
    estimatedDownloadBytes: Math.round(54.2 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(Multilingual, v2)",
    benchmarkScore: 74.27,
  },
  harrier06b: {
    id: "microsoft/harrier-oss-v1-0.6b",
    label: "Harrier OSS v1 0.6B",
    paramsBillions: 0.6,
    dimensions: 1024,
    maxTokens: 32_768,
    license: "MIT",
    estimatedDownloadBytes: Math.round(1.25 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(Multilingual, v2)",
    benchmarkScore: 69,
  },
  qwen3_8b: {
    id: "Qwen/Qwen3-Embedding-8B",
    label: "Qwen3 Embedding 8B (7.57B)",
    paramsBillions: 7.57,
    dimensions: 4096,
    matryoshkaDimensions: [512, 1024, 2048, 4096],
    maxTokens: 32_768,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(15.2 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(Multilingual, v2)",
    benchmarkScore: 70.58,
  },
  qwen3_06b: {
    id: "Qwen/Qwen3-Embedding-0.6B",
    label: "Qwen3 Embedding 0.6B",
    paramsBillions: 0.6,
    dimensions: 1024,
    matryoshkaDimensions: [256, 512, 1024],
    maxTokens: 32_768,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(1.25 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(cmn, v1)",
    benchmarkScore: 66.3,
  },
  f2llm14b: {
    id: "codefuse-ai/F2LLM-v2-14B",
    label: "F2LLM v2 14B",
    paramsBillions: 14.2,
    dimensions: 5120,
    matryoshkaDimensions: [512, 1024, 2048, 5120],
    maxTokens: 32_768,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(28.5 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(eng / Europe / Code)",
    benchmarkScore: 73.08,
  },
  f2llm8b: {
    id: "codefuse-ai/F2LLM-v2-8B",
    label: "F2LLM v2 8B (7.57B)",
    paramsBillions: 7.57,
    dimensions: 4096,
    matryoshkaDimensions: [512, 1024, 2048, 4096],
    maxTokens: 32_768,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(15.2 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(Europe / Code)",
    benchmarkScore: 72.86,
  },
  f2llm17b: {
    id: "codefuse-ai/F2LLM-v2-1.7B",
    label: "F2LLM v2 1.7B",
    paramsBillions: 1.72,
    dimensions: 2048,
    matryoshkaDimensions: [512, 1024, 2048],
    maxTokens: 32_768,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(3.5 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "MTEB(eng / Europe / Code)",
    benchmarkScore: 71.63,
  },
  giga10b: {
    id: "ai-sage/Giga-Embeddings-instruct-10B-A1.8B-0826",
    label: "Giga-Embeddings 10B-A1.8B (0826)",
    paramsBillions: 10,
    activeParamsBillions: 1.8,
    dimensions: 1536,
    maxTokens: 8192,
    license: "MIT",
    estimatedDownloadBytes: Math.round(20.5 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "giga-embeddings-benchmark / ruMTEB",
    benchmarkScore: 74.98,
  },
  giga3b: {
    id: "ai-sage/Giga-Embeddings-instruct-3B-0826",
    label: "Giga-Embeddings 3B (0826)",
    paramsBillions: 3,
    dimensions: 2048,
    maxTokens: 8192,
    license: "MIT",
    estimatedDownloadBytes: Math.round(6.2 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "giga-embeddings-benchmark / ruMTEB",
    benchmarkScore: 74.56,
  },
  giga480m: {
    id: "ai-sage/Giga-Embeddings-instruct-480M-0826",
    label: "Giga-Embeddings 480M (0826)",
    paramsBillions: 0.48,
    dimensions: 1024,
    maxTokens: 8192,
    license: "MIT",
    estimatedDownloadBytes: Math.round(1.05 * GIB),
    promptStyle: "instruct-query",
    benchmarkName: "giga-embeddings-benchmark / ruMTEB",
    benchmarkScore: 70.98,
  },
  fridaV2_2b: {
    id: "ai-forever/FRIDA-Embeddings-V2-2B",
    label: "FRIDA Embeddings V2 2B",
    paramsBillions: 2,
    dimensions: 2048,
    matryoshkaDimensions: [512, 1024, 2048],
    maxTokens: 32_768,
    license: "MIT",
    estimatedDownloadBytes: Math.round(4.2 * GIB),
    promptStyle: "frida-v2",
    benchmarkName: "ruMTEB / ViDoRe",
    benchmarkScore: 73.1,
  },
} as const satisfies Record<string, EmbeddingCatalogEntry>;

export type TierTriple = Readonly<Record<HardwareRamTier, EmbeddingCatalogEntry>>;

export const GLOBAL_EMBEDDING_TRIPLE: TierTriple = {
  "32b": MODELS.harrier27b,
  "8b": MODELS.qwen3_8b,
  "2b": MODELS.harrier06b,
};

function withBench(
  entry: EmbeddingCatalogEntry,
  benchmarkName: string,
  benchmarkScore?: number,
): EmbeddingCatalogEntry {
  return {
    ...entry,
    benchmarkName,
    ...(benchmarkScore === undefined ? {} : { benchmarkScore }),
  };
}

export const REGIONAL_EMBEDDING_TRIPLES: Readonly<Record<string, TierTriple>> = {
  en: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(eng, v2)", 73.08),
    "8b": withBench(MODELS.qwen3_8b, "MTEB(eng, v2)", 75.22),
    "2b": withBench(MODELS.f2llm17b, "MTEB(eng, v2)", 71.63),
  },
  ru: {
    "32b": MODELS.giga10b,
    "8b": MODELS.giga3b,
    "2b": MODELS.giga480m,
  },
  zh: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(cmn, v1)"),
    "8b": withBench(MODELS.qwen3_8b, "MTEB(cmn, v1)"),
    "2b": MODELS.qwen3_06b,
  },
  fr: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(fra, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(fra, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(fra, v1)"),
  },
  de: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(deu, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(deu, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(deu, v1)"),
  },
  pl: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(pol, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(pol, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(pol, v1)"),
  },
  nl: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(nld, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(nld, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(nld, v1)"),
  },
  es: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(Europe, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(Europe, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(Europe, v1)"),
  },
  europe: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(Europe, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(Europe, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(Europe, v1)"),
  },
  scandinavian: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(Scandinavian, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(Scandinavian, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(Scandinavian, v1)"),
  },
  ja: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(jpn, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(jpn, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(jpn, v1)"),
  },
  ko: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(kor, v2)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(kor, v2)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(kor, v2)"),
  },
  ar: {
    "32b": withBench(MODELS.harrier27b, "ArabicMTEB"),
    "8b": withBench(MODELS.qwen3_8b, "ArabicMTEB"),
    "2b": withBench(MODELS.harrier06b, "ArabicMTEB"),
  },
  indic: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(Indic, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(Indic, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(Indic, v1)"),
  },
  fa: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(fas, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(fas, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(fas, v1)"),
  },
  vi: {
    "32b": withBench(MODELS.f2llm14b, "MTEB(vie, v1)"),
    "8b": withBench(MODELS.f2llm8b, "MTEB(vie, v1)"),
    "2b": withBench(MODELS.f2llm17b, "MTEB(vie, v1)"),
  },
};

const LANGUAGE_TO_REGION: Readonly<Record<string, string>> = {
  en: "en",
  ru: "ru",
  zh: "zh",
  cmn: "zh",
  yue: "zh",
  fr: "fr",
  de: "de",
  pl: "pl",
  nl: "nl",
  es: "es",
  it: "europe",
  pt: "europe",
  cs: "europe",
  uk: "europe",
  ro: "europe",
  sv: "scandinavian",
  da: "scandinavian",
  no: "scandinavian",
  nb: "scandinavian",
  nn: "scandinavian",
  ja: "ja",
  ko: "ko",
  ar: "ar",
  hi: "indic",
  bn: "indic",
  ta: "indic",
  te: "indic",
  mr: "indic",
  fa: "fa",
  vi: "vi",
};

export function normalizeLocaleRegionKey(rawLocale: string): {
  readonly normalizedLocale: string;
  readonly regionKey: string | null;
} {
  const cleaned = rawLocale
    .trim()
    .replace(/[.@].*$/, "")
    .replaceAll("_", "-");
  const normalizedLocale = cleaned === "" ? "en" : cleaned;
  const primary = normalizedLocale.split("-")[0]?.toLowerCase() ?? "";
  return {
    normalizedLocale,
    regionKey: LANGUAGE_TO_REGION[primary] ?? null,
  };
}

export function detectSystemLocale(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = (env.LC_ALL || env.LC_MESSAGES || env.LANG || "").trim();
  if (fromEnv !== "" && fromEnv.toLowerCase() !== "c" && !fromEnv.toLowerCase().startsWith("c.")) {
    return fromEnv;
  }
  try {
    return new Intl.DateTimeFormat().resolvedOptions().locale || "en";
  } catch {
    return "en";
  }
}

export function recommendEmbeddingModels(options: {
  readonly locale?: string;
  readonly totalMemBytes: number;
}): LocaleEmbeddingRecommendation {
  const rawLocale = options.locale ?? detectSystemLocale();
  const { normalizedLocale, regionKey } = normalizeLocaleRegionKey(rawLocale);
  const tier = resolveHardwareRamTier(options.totalMemBytes);
  const globalPick = GLOBAL_EMBEDDING_TRIPLE[tier];
  const regionalTriple = regionKey === null ? undefined : REGIONAL_EMBEDDING_TRIPLES[regionKey];
  const hasRegionalLeaderboard = regionalTriple !== undefined;
  const regionalPick = regionalTriple?.[tier] ?? globalPick;
  const tierLabel = tier === "32b" ? "<32B (128GB+ RAM)" : tier === "8b" ? "<8B (48GB+ RAM)" : "<2B (<48GB RAM)";
  const caption = hasRegionalLeaderboard
    ? `Tier ${tierLabel} · Regional (${normalizedLocale} — ${regionalPick.benchmarkName}): ${regionalPick.id} · Global (${globalPick.benchmarkName}): ${globalPick.id}`
    : `Tier ${tierLabel} · Global (${globalPick.benchmarkName}): ${globalPick.id} (no dedicated MTEB regional board for "${normalizedLocale}")`;

  return {
    tier,
    detectedLocale: normalizedLocale,
    matchedRegionKey: regionKey ?? "global",
    hasRegionalLeaderboard,
    selected: regionalPick,
    regional: regionalPick,
    global: globalPick,
    caption,
  };
}

export const ALL_EMBEDDING_CATALOG_MODELS: readonly EmbeddingCatalogEntry[] = Object.values(MODELS);

export function findEmbeddingCatalogModel(modelId: string): EmbeddingCatalogEntry | undefined {
  const trimmed = modelId.trim().toLowerCase();
  return ALL_EMBEDDING_CATALOG_MODELS.find((entry) => entry.id.toLowerCase() === trimmed);
}

const DEFAULT_RETRIEVAL_INSTRUCT =
  "Given a software engineering search query, retrieve relevant project memory notes that answer or constrain the query";

export function formatTextForEmbedding(
  modelId: string,
  text: string,
  purpose: "query" | "document" = "document",
  title?: string,
): string {
  const known = findEmbeddingCatalogModel(modelId);
  const lower = modelId.toLowerCase();
  const style: EmbeddingPromptStyle =
    known?.promptStyle ??
    (lower.includes("frida-embeddings-v2")
      ? "frida-v2"
      : lower.includes("frida")
        ? "frida-v1"
        : lower.includes("qwen3-embedding") ||
            lower.includes("f2llm") ||
            lower.includes("harrier") ||
            lower.includes("giga-embeddings")
          ? "instruct-query"
          : "raw");

  switch (style) {
    case "instruct-query":
      return purpose === "query" ? `Instruct: ${DEFAULT_RETRIEVAL_INSTRUCT}\nQuery: ${text}` : text;
    case "frida-v1":
      return purpose === "query" ? `search_query: ${text}` : `search_document: ${text}`;
    case "frida-v2":
      if (purpose === "document" && title !== undefined && title.trim() !== "") {
        return `title: ${title.trim()} | text: ${text}`;
      }
      return text;
    case "raw":
      return text;
  }
}

export const DECISION_CATALOG: Readonly<Record<HardwareRamTier, DecisionCatalogEntry>> = {
  "32b": {
    id: "ai-forever/FRIDA-Decisions-V2-28B-A2.5B",
    label: "FRIDA Decisions V2 28B-A2.5B",
    paramsBillions: 28,
    activeParamsBillions: 2.5,
    maxTokens: 32_768,
    multimodalImages: 16,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(56.5 * GIB),
    summary:
      "Calibrated MoE decision, choice, ordinal score & reranking model (28B total / 2.5B active, RU+EN+Vision).",
  },
  "8b": {
    id: "ai-forever/FRIDA-Decisions-V2-1.8B",
    label: "FRIDA Decisions V2 1.8B",
    paramsBillions: 1.8,
    maxTokens: 32_768,
    multimodalImages: 16,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(3.8 * GIB),
    summary: "Compact calibrated decision, choice, ordinal score & reranking model (1.8B BF16, RU+EN+Vision).",
  },
  "2b": {
    id: "ai-forever/FRIDA-Decisions-V2-1.8B",
    label: "FRIDA Decisions V2 1.8B",
    paramsBillions: 1.8,
    maxTokens: 32_768,
    multimodalImages: 16,
    license: "Apache-2.0",
    estimatedDownloadBytes: Math.round(3.8 * GIB),
    summary: "Compact calibrated decision, choice, ordinal score & reranking model (1.8B BF16, RU+EN+Vision).",
  },
};

export const ALL_DECISION_CATALOG_MODELS: readonly DecisionCatalogEntry[] = [
  DECISION_CATALOG["32b"],
  DECISION_CATALOG["8b"],
];

export function recommendDecisionModel(totalMemBytes: number): {
  readonly tier: HardwareRamTier;
  readonly selected: DecisionCatalogEntry;
  readonly alternatives: readonly DecisionCatalogEntry[];
} {
  const tier = resolveHardwareRamTier(totalMemBytes);
  const selected = DECISION_CATALOG[tier];
  return {
    tier,
    selected,
    alternatives: ALL_DECISION_CATALOG_MODELS,
  };
}

export function findDecisionCatalogModel(modelId: string): DecisionCatalogEntry | undefined {
  const trimmed = modelId.trim().toLowerCase();
  return ALL_DECISION_CATALOG_MODELS.find((entry) => entry.id.toLowerCase() === trimmed);
}
