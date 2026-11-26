/** Model name normalization and distinguishing workspace project labels shared across packages. */

export const BADGE_TAGS: ReadonlySet<string> = new Set([
  "free",
  "thinking",
  "extended",
  "beta",
  "preview",
  "nitro",
  "online",
  "floor",
  "exacto",
]);

export const KNOWN_MODEL_TOKENS: Readonly<Record<string, string | undefined>> = {
  gpt: "GPT",
  gpt4: "GPT-4",
  gpt4o: "GPT-4o",
  gpt5: "GPT-5",
  chatgpt: "ChatGPT",
  glm: "GLM",
  glm4: "GLM-4",
  chatglm: "ChatGLM",
  ai: "AI",
  nvidia: "NVIDIA",
  openai: "OpenAI",
  xai: "xAI",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  qwen2: "Qwen2",
  "qwen2.5": "Qwen2.5",
  qwen3: "Qwen3",
  "qwen3.5": "Qwen3.5",
  qwen4: "Qwen4",
  qwq: "QwQ",
  qvq: "QvQ",
  minimax: "MiniMax",
  codellama: "CodeLlama",
  starcoder: "StarCoder",
  starcoder2: "StarCoder2",
  deepcoder: "DeepCoder",
  wizardlm: "WizardLM",
  wizardcoder: "WizardCoder",
  internlm: "InternLM",
  internvl: "InternVL",
  olmo: "OLMo",
  olmoe: "OLMoE",
  molmo: "Molmo",
  dbrx: "DBRX",
  rwkv: "RWKV",
  ernie: "ERNIE",
  lfm: "LFM",
  lfm2: "LFM2",
  afm: "AFM",
  nemotron: "Nemotron",
  mixtral: "Mixtral",
  mistral: "Mistral",
  pixtral: "Pixtral",
  codestral: "Codestral",
  ministral: "Ministral",
  magistral: "Magistral",
  devstral: "Devstral",
  claude: "Claude",
  sonnet: "Sonnet",
  haiku: "Haiku",
  opus: "Opus",
  gemini: "Gemini",
  gemma: "Gemma",
  learnlm: "LearnLM",
  grok: "Grok",
  llama: "Llama",
  hermes: "Hermes",
  nous: "Nous",
  sonar: "Sonar",
  r1: "R1",
  v2: "V2",
  "v2.5": "V2.5",
  v3: "V3",
  "v3.1": "V3.1",
  o1: "o1",
  o3: "o3",
  o4: "o4",
  "4o": "4o",
  vl: "VL",
  moe: "MoE",
  it: "IT",
  fp8: "FP8",
  fp16: "FP16",
  bf16: "BF16",
  int4: "INT4",
  int8: "INT8",
  awq: "AWQ",
  gptq: "GPTQ",
  gguf: "GGUF",
};

/** Each project's shortest trailing path no other project shares: `here.build/harness` beside `packages/harness`. */
export function projectNames(paths: readonly string[]): Map<string, string> {
  const segments = new Map(paths.map((path) => [path, path.split(/[\\/]/).filter(Boolean)]));
  const tail = (of: readonly string[], n: number): string => of.slice(-n).join("/");
  const names = new Map<string, string>();
  for (const [path, parts] of segments) {
    let depth = 1;
    while (
      depth < parts.length &&
      [...segments].some(([other, otherParts]) => other !== path && tail(otherParts, depth) === tail(parts, depth))
    ) {
      depth += 1;
    }
    names.set(path, tail(parts, depth) || path);
  }
  return names;
}

/** Formats a raw model identifier or provider API name into a clean display label. */
export function naturalName(id: string, apiName?: string): string {
  const cleanedApi = apiName === undefined ? "" : stripApiName(apiName);
  if (cleanedApi !== "") return normalizeModelPhrase(cleanedApi);
  const slug = stripBadgesFromSlug(stripVendorPrefix(id.trim()));
  if (slug === "") return id.trim();
  const normalizedSlug = slug
    .replaceAll(/\bcommand-r-plus\b/gi, "Command-R+")
    .replaceAll(/\bcommand-r\+/gi, "Command-R+")
    .replaceAll(/\bcommand-r\b/gi, "Command-R")
    .replaceAll(/\bcommand-a\b/gi, "Command-A");
  return normalizedSlug
    .split(/[\s_]+/)
    .flatMap((chunk) => (/^Command-(?:A|R\+?)$/i.test(chunk) ? [chunk] : chunk.split("-")))
    .filter((part) => part !== "")
    .map(formatModelToken)
    .join(" ");
}

export function stripVendorPrefix(id: string): string {
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) return id;
  return id.slice(slash + 1);
}

function stripBadgesFromSlug(slug: string): string {
  const withoutColon = slug.split(":")[0] ?? slug;
  const parts = withoutColon.split("-").filter((part) => part !== "");
  while (parts.length > 1 && BADGE_TAGS.has(parts[parts.length - 1]!.toLowerCase())) {
    parts.pop();
  }
  return parts.join("-");
}

function stripApiName(apiName: string): string {
  let text = apiName.trim();
  const colon = text.indexOf(": ");
  if (colon > 0) text = text.slice(colon + 2).trim();
  text = text
    .replaceAll(/\s*\(([^()]+)\)\s*$/g, (full, inner: string) =>
      BADGE_TAGS.has(inner.trim().toLowerCase()) || inner.trim().toLowerCase() === "self-moderated" ? "" : full,
    )
    .trim();
  return text;
}

function normalizeModelPhrase(phrase: string): string {
  const replaced = phrase
    .replaceAll(/\bcommand[\s-]+r[\s-]+plus\b/gi, "Command-R+")
    .replaceAll(/\bcommand[\s-]+r\+/gi, "Command-R+")
    .replaceAll(/\bcommand[\s-]+r\b/gi, "Command-R")
    .replaceAll(/\bcommand[\s-]+a\b/gi, "Command-A");
  return replaced
    .split(/\s+/)
    .filter((word) => word !== "")
    .map((word) => {
      if (/^Command-(?:A|R\+?)$/i.test(word)) return word;
      if (word.includes("-")) {
        return word
          .split("-")
          .map((sub) => formatModelToken(sub))
          .join("-");
      }
      return formatModelToken(word);
    })
    .join(" ");
}

function formatModelToken(part: string): string {
  if (/^Command-(?:A|R\+?)$/i.test(part)) {
    const suffix = part.slice("Command-".length).toUpperCase();
    return `Command-${suffix}`;
  }
  const lower = part.toLowerCase();
  const known = KNOWN_MODEL_TOKENS[lower];
  if (known !== undefined) return known;
  if (lower.startsWith("a") && lower.endsWith("b") && isNumericToken(lower.slice(1, -1))) {
    return part.toUpperCase();
  }
  if (lower.endsWith("b") || lower.endsWith("m") || lower.endsWith("k")) {
    const unit = lower.slice(-1).toUpperCase();
    const stem = lower.slice(0, -1);
    if (isNumericToken(stem)) return `${stem}${unit}`;
    const xIndex = stem.indexOf("x");
    if (xIndex > 0 && /^\d+$/.test(stem.slice(0, xIndex)) && isNumericToken(stem.slice(xIndex + 1))) {
      return `${stem.slice(0, xIndex)}x${stem.slice(xIndex + 1)}${unit}`;
    }
  }
  return part.charAt(0).toUpperCase() + part.slice(1);
}

function isNumericToken(value: string): boolean {
  if (value === "") return false;
  const parts = value.split(".");
  if (parts.length > 2) return false;
  return parts.every((segment) => segment !== "" && /^\d+$/.test(segment));
}
