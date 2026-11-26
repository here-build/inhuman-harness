import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "vitest";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const uiSrcDir = path.join(rootDir, "packages/harness-ui/src");
const transcriptSrcDir = path.join(rootDir, "packages/harness-transcript/src");

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__") continue;
    const full = path.join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      (entry.endsWith(".ts") || entry.endsWith(".tsx")) &&
      !entry.endsWith(".test.ts") &&
      !entry.endsWith(".test.tsx")
    ) {
      results.push(full);
    }
  }
  return results;
}

const TAILWIND_VARIANT_PREFIX =
  /^(?:hover|focus-visible|focus|disabled|first|pointer-coarse|min-\[|max-\[|data-\[|aria-\[|\[\.|\[&)/;

const TAILWIND_UTILITY_TOKEN = new RegExp(
  [
    String.raw`^text-(?:ink|muted|subtle|danger|warning|success|xs|sm|base|lg|xl|2xl|left|right|center|balance)$`,
    String.raw`^bg-(?:canvas|wash|raised|field|hover|selected|ink|danger|warning|success|transparent)$`,
    String.raw`^border-(?:edge|line|danger|warning|transparent|[trblsxy]?(?:-[02])?|0|2)$`,
    String.raw`^rounded-(?:none|xs|sm|md|lg|full|\[)`,
    String.raw`^font-(?:strong|sans|heading|mono)$`,
    String.raw`^flex(?:-1|-none|-col|-row|-wrap)?$`,
    String.raw`^inline-(?:flex|grid|block)$`,
    String.raw`^grid(?:-cols-)?`,
    String.raw`^(?:place-items|items|justify|gap)-`,
    String.raw`^(?:min|max)-[wh]-`,
    String.raw`^(?:size|shrink|grow)-`,
    String.raw`^(?:truncate|cursor-[a-z-]+|pointer-events-none|relative|sticky|absolute|sr-only|block|hidden)$`,
    String.raw`^(?:overflow|inset|top|right|bottom|left|z)-`,
    String.raw`^(?:p|px|py|pt|pb|pl|pr|ps|pe|m|mx|my|mt|mb|ml|mr|ms|me)-`,
    String.raw`^(?:-translate-y-|h-1$|w-full$)`,
    String.raw`^(?:leading|tracking|line-clamp)-`,
    String.raw`^(?:tabular-nums|break-words|break-all|normal-case|no-underline)$`,
    String.raw`^\[font-variant`,
  ].join("|"),
);

function inspectTokens(fragment: string, hits: string[]): void {
  const cleaned = fragment.replaceAll(/\$\{[^}]*\}/g, " ");
  for (const token of cleaned.split(/\s+/)) {
    if (token === "") continue;
    if (TAILWIND_VARIANT_PREFIX.test(token) || TAILWIND_UTILITY_TOKEN.test(token)) {
      hits.push(token);
    }
  }
}

function findTailwindTokens(source: string): string[] {
  const hits: string[] = [];
  const classAttrRegex = /(?:className|Class)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\}|\{([^}]+)\})/g;
  for (const match of source.matchAll(classAttrRegex)) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
    for (const literal of raw.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`/g)) {
      inspectTokens(literal[1] ?? literal[2] ?? literal[3] ?? "", hits);
    }
    if (match[1] !== undefined || match[2] !== undefined || match[3] !== undefined) {
      inspectTokens(raw, hits);
    }
  }
  return hits;
}

describe("CSS isolation for white-label UI packages", () => {
  test("harness-ui and harness-transcript use zero raw Tailwind utility classes", () => {
    const files = [...collectSourceFiles(uiSrcDir), ...collectSourceFiles(transcriptSrcDir)];
    const violations: string[] = [];
    for (const file of files) {
      const tokens = findTailwindTokens(readFileSync(file, "utf8"));
      if (tokens.length > 0) {
        violations.push(`${path.relative(rootDir, file)}: ${tokens.join(", ")}`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("web surface styles.css does not scan package sources with @source", () => {
    const webStyles = readFileSync(path.join(rootDir, "surfaces/web/src/styles.css"), "utf8");
    expect(webStyles).not.toMatch(/@source\s+["'][^"']*harness-(?:ui|transcript)/);
  });

  test("harness-ui does not depend on or import tailwind-merge", () => {
    const pkg = JSON.parse(readFileSync(path.join(rootDir, "packages/harness-ui/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["tailwind-merge"]).toBeUndefined();
    expect(pkg.devDependencies?.["tailwind-merge"]).toBeUndefined();
    const cnSource = readFileSync(path.join(uiSrcDir, "lib/cn.ts"), "utf8");
    expect(cnSource).not.toContain("tailwind-merge");
  });
});
