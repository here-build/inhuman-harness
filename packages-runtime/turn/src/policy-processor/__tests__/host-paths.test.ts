/**
 * Host half of the floor: symlinks resolve before the verdict (stricter wins), and
 * `web_extract` is an exfiltration channel that asks.
 */
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { SystemToolJob } from "@inhuman.tools/harness-model";
import { bindPolicy, reasonableDefaultsSource } from "@inhuman.tools/policy/floor";
import { when } from "mobx";
import { describe, expect, it } from "vitest";

import { createLocalFsWorkspaceEnv } from "../../tool-runtime/workspace-env.js";
import { resolvedWorkspacePath, resolveWorkspacePathSync } from "../real-path.js";
import { selfProtectedRoots, withSelfProtection } from "../self-protect.js";
import { read, shell, TIMEOUT, write } from "./_helpers/jobs.js";
import { setup } from "./_helpers/orchestrator.js";

async function stamped(job: { policyResult: unknown }): Promise<void> {
  await when(() => job.policyResult !== null, { timeout: TIMEOUT });
}

function fixture(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "floor-links-")));
  writeFileSync(path.join(root, ".env"), "SECRET=1\n");
  writeFileSync(path.join(root, "plain.txt"), "x\n");
  mkdirSync(path.join(root, ".git", "hooks"), { recursive: true });
  symlinkSync(".env", path.join(root, "notes.txt"));
  symlinkSync(".git/hooks", path.join(root, "linked-hooks"));
  symlinkSync("/etc", path.join(root, "etc-link"));
  symlinkSync("plain.txt", path.join(root, "alias.txt"));
  return root;
}

describe("resolvedWorkspacePath", () => {
  it("spells the real target against the real root when local WorkspaceEnvPort is bound", async () => {
    const root = fixture();
    const env = createLocalFsWorkspaceEnv(root);
    expect(await resolvedWorkspacePath(root, "notes.txt")).toBeUndefined();
    expect(await resolvedWorkspacePath(root, "notes.txt", env)).toBe(".env");
    expect(await resolvedWorkspacePath(root, "linked-hooks/pre-commit", env)).toBe(".git/hooks/pre-commit");
    expect(await resolvedWorkspacePath(root, "plain.txt", env)).toBeUndefined();
    expect(await resolvedWorkspacePath(root, "not/yet/there.txt", env)).toBeUndefined();
  });
});

describe("symlinks in file tools", () => {
  it("a link to a read_block file is judged as the target", async () => {
    const root = fixture();
    using bag = setup({ policy: "manual", policyProgram: reasonableDefaultsSource, path: root });
    const viaLink = read("notes.txt");
    const plain = read("plain.txt");
    const viaAlias = read("alias.txt");
    const outside = read("etc-link/passwd");
    for (const job of [viaLink, plain, viaAlias, outside]) bag.enqueue(job);
    await Promise.all([viaLink, plain, viaAlias, outside].map((job) => stamped(job)));
    expect([viaLink.policyResult, plain.policyResult, viaAlias.policyResult, outside.policyResult]).toEqual([
      "block",
      "policyApprove",
      "policyApprove",
      "deny",
    ]);
  });

  it("a write through a linked directory (new file) is judged as the target", async () => {
    const root = fixture();
    using bag = setup({ policy: "manual", policyProgram: reasonableDefaultsSource, path: root });
    const hook = write("linked-hooks/pre-commit");
    const via = write("notes.txt");
    bag.enqueue(hook);
    bag.enqueue(via);
    await Promise.all([stamped(hook), stamped(via)]);
    expect([hook.policyResult, via.policyResult]).toEqual(["block", "block"]);
  });
});

describe("web_extract", () => {
  it("asks; web_search stays approved", async () => {
    using bag = setup({ policy: "manual", policyProgram: reasonableDefaultsSource });
    const extract = new SystemToolJob({
      toolCallId: "we-1",
      name: "web_extract",
      argsJson: JSON.stringify({ url: "https://example.test/?q=SECRET" }),
    });
    const search = new SystemToolJob({
      toolCallId: "ws-1",
      name: "web_search",
      argsJson: JSON.stringify({ query: "x" }),
    });
    bag.enqueue(extract);
    bag.enqueue(search);
    await Promise.all([stamped(extract), stamped(search)]);
    expect([extract.policyResult, search.policyResult]).toEqual(["ask", "policyApprove"]);
  });
});

describe("self-protection", () => {
  const roots = selfProtectedRoots({}, "/Users/me");
  const policy = bindPolicy(withSelfProtection(JSON.parse(reasonableDefaultsSource), roots));

  it("names the real gate locations", () => {
    expect(roots).toEqual(["/Users/me/.harness", "/Users/me/.inhuman", "/Users/me/.pi/agent"]);
    expect(selfProtectedRoots({ PI_CODING_AGENT_DIR: "/opt/pi", INHUMAN_HOME: "/opt/ih" }, "/Users/me")).toEqual([
      "/Users/me/.harness",
      "/Users/me/.inhuman",
      "/opt/ih",
      "/opt/pi",
    ]);
  });

  it.each([
    "/Users/me/.harness/policy.json",
    "/Users/me/.harness/commands/x.scm",
    "/Users/me/.inhuman/bots/x.md",
    "/Users/me/.pi/agent/policy-pi.json",
    "/Users/me/.pi/agent/policy-pi-authorize.scm",
    "/Users/me/.HARNESS/policy.json",
    ".pi/policy-pi.json",
  ])("blocks writes to %s", (p) => expect(policy.write(p)).toBe("block"));

  it.each([
    "packages-policy/policy/authorize.scm",
    "src/policy.json",
    "policy.json",
    "src/.harness/x.ts",
    "packages-runtime/turn/policy/auto-mode-ask.scm",
  ])("leaves the same-named repo file %s alone", (p) => expect(policy.write(p)).toBe("ask"));

  it("a document with no write cluster is unchanged", () => {
    expect(withSelfProtection({ bash: "approve" }, roots)).toEqual({ bash: "approve" });
  });
});

describe("symlinks in bash commands", () => {
  it("judges concrete operands, redirects, globs, dangling links, and loops against canonical targets", async () => {
    const root = fixture();
    const env = createLocalFsWorkspaceEnv(root);
    mkdirSync(path.join(root, ".ssh"), { recursive: true });
    symlinkSync(".ssh", path.join(root, "ssh-link"));
    symlinkSync("loop-b", path.join(root, "loop-a"));
    symlinkSync("loop-a", path.join(root, "loop-b"));
    symlinkSync(".git/hooks/pre-commit", path.join(root, "dangling-hook"));

    expect(resolveWorkspacePathSync(root, "notes.txt")).toBeUndefined();
    expect(resolveWorkspacePathSync(root, "loop-a", env)).toEqual({ uncertain: true });
    expect(resolveWorkspacePathSync(root, "dangling-hook", env)).toEqual({ resolved: ".git/hooks/pre-commit" });
    expect(resolveWorkspacePathSync(root, "ssh-link/*.key", env)).toEqual({ resolved: ".ssh/*.key" });
    expect(resolveWorkspacePathSync(root, "../outside.txt", env)).toEqual({
      resolved: path.resolve(root, "../outside.txt"),
    });
    expect(resolveWorkspacePathSync(root, "sub/../.env", env)).toEqual({ resolved: ".env" });

    using bag = setup({ policy: "manual", policyProgram: reasonableDefaultsSource, path: root });
    const catEnv = shell("cat notes.txt");
    const catDotEnv = shell("cat sub/../.env");
    const catOutside = shell("cat etc-link/passwd");
    const catParentOutside = shell("cat ../outside.txt");
    const redirOutside = shell("cat < etc-link/passwd");
    const catGlob = shell("cat ssh-link/*.key");
    const teeGlob = shell("tee linked-hooks/*.sh");
    const catLoop = shell("cat loop-a");
    const teeDangling = shell("tee dangling-hook");
    const catPlain = shell("cat alias.txt");
    for (const job of [
      catEnv,
      catDotEnv,
      catOutside,
      catParentOutside,
      redirOutside,
      catGlob,
      teeGlob,
      catLoop,
      teeDangling,
      catPlain,
    ]) {
      bag.enqueue(job);
    }
    await Promise.all(
      [
        catEnv,
        catDotEnv,
        catOutside,
        catParentOutside,
        redirOutside,
        catGlob,
        teeGlob,
        catLoop,
        teeDangling,
        catPlain,
      ].map(stamped),
    );
    expect([
      catEnv.policyResult,
      catDotEnv.policyResult,
      catOutside.policyResult,
      catParentOutside.policyResult,
      redirOutside.policyResult,
      catGlob.policyResult,
      teeGlob.policyResult,
      catLoop.policyResult,
      teeDangling.policyResult,
      catPlain.policyResult,
    ]).toEqual(["block", "block", "deny", "deny", "deny", "block", "block", "ask", "block", "policyApprove"]);
  });
});
