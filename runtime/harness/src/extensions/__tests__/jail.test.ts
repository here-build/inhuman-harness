import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { jailedInside } from "../jail.js";

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRoot(prefix = "jail-test-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}

describe("jailedInside (#49)", () => {
  it("resolves regular files inside root and rejects parent traversal", () => {
    const root = makeRoot();
    mkdirSync(join(root, "behavior"), { recursive: true });
    const inside = join(root, "behavior", "ok.scm");
    writeFileSync(inside, "()");
    expect(jailedInside(root, "behavior/ok.scm")).toBe(inside);
    expect(jailedInside(root, "../etc/passwd")).toBeNull();
  });

  it("rejects symlink files, symlink dirs, and dangling symlinks escaping root", () => {
    const root = makeRoot();
    const outside = makeRoot("jail-outside-");
    const secretFile = join(outside, "secret.scm");
    writeFileSync(secretFile, "secret");

    mkdirSync(join(root, "behavior"), { recursive: true });
    symlinkSync(secretFile, join(root, "behavior", "evil.scm"));
    symlinkSync(outside, join(root, "linked-dir"));
    symlinkSync(join(outside, "missing.scm"), join(root, "behavior", "dangling.scm"));

    expect(jailedInside(root, "behavior/evil.scm")).toBeNull();
    expect(jailedInside(root, "linked-dir/secret.scm")).toBeNull();
    expect(jailedInside(root, "behavior/dangling.scm")).toBeNull();
  });

  it("supports a symlinked plugin package root while still containing internal symlinks", () => {
    const realPkg = makeRoot("jail-real-pkg-");
    mkdirSync(join(realPkg, "behavior"), { recursive: true });
    const inside = join(realPkg, "behavior", "session.scm");
    writeFileSync(inside, "()");

    const nodeModules = makeRoot("jail-nm-");
    const linkedPkg = join(nodeModules, "plugin-pkg");
    symlinkSync(realPkg, linkedPkg);

    const outside = makeRoot("jail-outside2-");
    writeFileSync(join(outside, "leak.scm"), "leak");
    symlinkSync(join(outside, "leak.scm"), join(realPkg, "behavior", "leak.scm"));

    expect(jailedInside(linkedPkg, "behavior/session.scm")).toBe(inside);
    expect(jailedInside(linkedPkg, "behavior/missing.scm")).toBe(join(linkedPkg, "behavior", "missing.scm"));
    expect(jailedInside(linkedPkg, "behavior/leak.scm")).toBeNull();

    // Callers such as manifest resolution pass `resolve(dirname(realTarget), "../other/file.scm")`.
    mkdirSync(join(realPkg, "other"), { recursive: true });
    const sibling = join(realPkg, "other", "file.scm");
    writeFileSync(sibling, "()");
    expect(jailedInside(linkedPkg, resolve(dirname(inside), "../other/file.scm"))).toBe(sibling);
    expect(jailedInside(linkedPkg, resolve(dirname(inside), "../../outside/secret.scm"))).toBeNull();
  });
});
