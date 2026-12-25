import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { discoverInstructions, discoverScopedInstructions } from "../index.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function repo(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "instructions-ext-")));
  roots.push(root);
  mkdirSync(join(root, ".git"));
  return root;
}

function file(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

describe("extended ecosystem instruction discovery", () => {
  it("discovers GEMINI.md, .cursorrules, and .github/copilot-instructions.md at root and ancestors", () => {
    const root = repo();
    file(join(root, "AGENTS.md"), "root-agents");
    file(join(root, "GEMINI.md"), "root-gemini");
    file(join(root, ".cursorrules"), "root-cursorrules");
    file(join(root, ".github", "copilot-instructions.md"), "root-copilot");
    file(join(root, "pkg", "GEMINI.md"), "pkg-gemini");
    file(join(root, "pkg", ".cursorrules"), "pkg-cursorrules");

    const found = discoverInstructions(join(root, "pkg"));
    expect(found.map((s) => s.text)).toEqual([
      "root-agents",
      "root-gemini",
      "root-cursorrules",
      "root-copilot",
      "pkg-gemini",
      "pkg-cursorrules",
    ]);
  });

  it("includes .cursor/rules/*.mdc with alwaysApply: true and defers glob-scoped rules", () => {
    const root = repo();
    file(
      join(root, ".cursor", "rules", "01-always.mdc"),
      `---
description: Global coding standard
alwaysApply: true
---
Always use strict mode.`,
    );
    file(
      join(root, ".cursor", "rules", "02-react.mdc"),
      `---
description: React components
alwaysApply: false
globs: ["src/**/*.tsx", "*.jsx"]
---
Prefer function components.`,
    );
    file(
      join(root, ".cursor", "rules", "03-sql.mdc"),
      `---
globs:
  - "db/**/*.sql"
---
Always parameterize queries.`,
    );

    const always = discoverInstructions(root);
    expect(always.map((s) => s.text)).toEqual(["Always use strict mode."]);
  });
});

describe("@file include directives", () => {
  it("expands relative @path/to/file.md includes inside workspace", () => {
    const root = repo();
    file(join(root, "docs", "style.md"), "Use 2 spaces.");
    file(join(root, "docs", "testing.md"), "Run vitest.");
    file(
      join(root, "AGENTS.md"),
      `# Main Rules
@docs/style.md
@./docs/testing.md
End.`,
    );

    const found = discoverInstructions(root);
    expect(found).toHaveLength(1);
    expect(found[0]?.text).toBe("# Main Rules\nUse 2 spaces.\nRun vitest.\nEnd.");
  });

  it("does not expand @directives inside fenced code blocks", () => {
    const root = repo();
    file(join(root, "docs", "secret.md"), "SHOULD_NOT_EXPAND");
    file(
      join(root, "AGENTS.md"),
      `Example:
\`\`\`md
@docs/secret.md
\`\`\``,
    );

    const found = discoverInstructions(root);
    expect(found[0]?.text).toContain("@docs/secret.md");
    expect(found[0]?.text).not.toContain("SHOULD_NOT_EXPAND");
  });

  it("guards against include cycles (direct and mutual)", () => {
    const root = repo();
    file(join(root, "a.md"), "from-a\n@b.md");
    file(join(root, "b.md"), "from-b\n@a.md\n@b.md");
    file(join(root, "AGENTS.md"), "root\n@a.md");

    const found = discoverInstructions(root);
    expect(found).toHaveLength(1);
    expect(found[0]?.text).toBe("root\nfrom-a\nfrom-b");
  });

  it("enforces bounded include depth <= 4", () => {
    const root = repo();
    file(join(root, "d1.md"), "L1\n@d2.md");
    file(join(root, "d2.md"), "L2\n@d3.md");
    file(join(root, "d3.md"), "L3\n@d4.md");
    file(join(root, "d4.md"), "L4\n@d5.md");
    file(join(root, "d5.md"), "L5_TOO_DEEP");
    file(join(root, "AGENTS.md"), "L0\n@d1.md");

    const found = discoverInstructions(root);
    expect(found[0]?.text).toBe("L0\nL1\nL2\nL3\nL4");
    expect(found[0]?.text).not.toContain("L5_TOO_DEEP");
  });

  it("rejects path-jail escapes (relative traversal, absolute path, and symlinks outside workspace)", () => {
    const root = repo();
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "instructions-outside-")));
    roots.push(outside);
    const secretFile = join(outside, "secret.md");
    file(secretFile, "TOP_SECRET_OUTSIDE");
    symlinkSync(secretFile, join(root, "linked-secret.md"));

    file(
      join(root, "AGENTS.md"),
      `Safe header
@../${join("..", secretFile)}
@${secretFile}
@linked-secret.md
Safe footer`,
    );

    const found = discoverInstructions(root);
    expect(found).toHaveLength(1);
    expect(found[0]?.text).toBe("Safe header\nSafe footer");
    expect(found[0]?.text).not.toContain("TOP_SECRET_OUTSIDE");
  });

  it("respects the overall 32 KiB byte cap across included files", () => {
    const root = repo();
    file(join(root, "huge.md"), "x".repeat(40_000));
    file(join(root, "AGENTS.md"), "header\n@huge.md");

    const found = discoverInstructions(root);
    expect(found).toHaveLength(1);
    expect(found[0]?.text.endsWith("…[truncated]")).toBe(true);
    expect(Buffer.byteLength(found[0]?.text ?? "")).toBeLessThanOrEqual(32 * 1024 + 32);
  });
});

describe("discoverScopedInstructions", () => {
  it("lazily discovers nested AGENTS.md and CLAUDE.md along touched paths below cwd, deduplicated", () => {
    const root = repo();
    file(join(root, "AGENTS.md"), "root-agents");
    file(join(root, "packages", "AGENTS.md"), "packages-agents");
    file(join(root, "packages", "ui", "CLAUDE.md"), "ui-claude");
    file(join(root, "packages", "ui", "src", "Button.tsx"), "export {}");
    file(join(root, "packages", "ui", "src", "Input.tsx"), "export {}");
    file(join(root, "packages", "api", "AGENTS.md"), "api-agents");
    file(join(root, "packages", "api", "index.ts"), "export {}");
    file(join(root, "packages", "untouched", "AGENTS.md"), "untouched-agents");

    const scoped = discoverScopedInstructions(root, [
      "packages/ui/src/Button.tsx",
      "packages/ui/src/Input.tsx",
      join(root, "packages", "api", "index.ts"),
    ]);

    expect(scoped.map((s) => s.text)).toEqual(["packages-agents", "ui-claude", "api-agents"]);
  });

  it("matches .cursor/rules/*.mdc globs against touchedPaths and deduplicates", () => {
    const root = repo();
    file(
      join(root, ".cursor", "rules", "react.mdc"),
      `---
alwaysApply: false
globs: ["packages/ui/**/*.{ts,tsx}"]
---
Use accessible ARIA roles.`,
    );
    file(
      join(root, ".cursor", "rules", "sql.mdc"),
      `---
globs:
  - "**/*.sql"
---
Use migrations.`,
    );
    file(
      join(root, ".cursor", "rules", "rust.mdc"),
      `---
globs: "*.rs"
---
Avoid unwrap.`,
    );
    file(join(root, "packages", "ui", "Button.tsx"), "");
    file(join(root, "packages", "ui", "Modal.ts"), "");
    file(join(root, "crates", "core", "lib.rs"), "");

    const scoped = discoverScopedInstructions(root, [
      "packages/ui/Button.tsx",
      "packages/ui/Modal.ts",
      "crates/core/lib.rs",
    ]);

    expect(scoped.map((s) => s.text)).toEqual(["Use accessible ARIA roles.", "Avoid unwrap."]);
  });

  it("respects cwd, excludePaths, and ignores paths outside workspaceRoot", () => {
    const root = repo();
    file(join(root, "packages", "AGENTS.md"), "packages-agents");
    file(join(root, "packages", "ui", "AGENTS.md"), "ui-agents");
    file(join(root, "packages", "ui", "CLAUDE.md"), "ui-claude");
    file(join(root, "packages", "ui", "Button.tsx"), "");

    const scoped = discoverScopedInstructions(root, ["packages/ui/Button.tsx", "../outside/evil.ts"], {
      cwd: join(root, "packages"),
      excludePaths: new Set([join(root, "packages", "ui", "CLAUDE.md")]),
    });

    expect(scoped.map((s) => s.text)).toEqual(["ui-agents"]);
  });
});
