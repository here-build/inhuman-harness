/**
 * policy/explain asks the same code the real license path asks. For each probe the outcome it reports
 * must equal what a real leaf does in the same session: runs, denied, prompts, or goes to a judge.
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { GrantRow } from "@inhuman.tools/harness-model";
import { bindPolicy, reasonableDefaultsSource, whichOnPath } from "@inhuman.tools/policy/floor";
import { when } from "mobx";
import { describe, expect, it } from "vitest";

import { explainCall, explainWorkspaceCall, type ExplainProbe } from "../explain.js";
import { floorVerdict, scopes } from "../scope.js";
import { read, shell, TIMEOUT, write } from "./_helpers/jobs.js";
import { setup } from "./_helpers/orchestrator.js";

const FLOOR = reasonableDefaultsSource;
const MODES = ["manual", "auto", "yolo"] as const;

type Case = { readonly name: string; readonly probe: ExplainProbe; readonly job: () => ReturnType<typeof shell> };
const CASES: Case[] = [
  { name: "ls", probe: { kind: "shell", command: "ls" }, job: () => shell("ls") },
  { name: "npm test (ask)", probe: { kind: "shell", command: "npm test" }, job: () => shell("npm test") },
  {
    name: "npm publish (soft-deny)",
    probe: { kind: "shell", command: "npm publish" },
    job: () => shell("npm publish"),
  },
  { name: "sudo (soft-deny privilege)", probe: { kind: "shell", command: "sudo ls" }, job: () => shell("sudo ls") },
  { name: "cat .env (block)", probe: { kind: "shell", command: "cat .env" }, job: () => shell("cat .env") },
  {
    name: "cat .e{nv,x} (block by brace)",
    probe: { kind: "shell", command: "cat .e{nv,x}" },
    job: () => shell("cat .e{nv,x}"),
  },
  { name: "rm -rf / (block)", probe: { kind: "shell", command: "rm -rf /" }, job: () => shell("rm -rf /") },
  { name: "read outside", probe: { kind: "path", cluster: "read", path: "/etc/hosts" }, job: () => read("/etc/hosts") },
  { name: "write in tree", probe: { kind: "path", cluster: "write", path: "src/a.ts" }, job: () => write("src/a.ts") },
  {
    name: "write lockfile",
    probe: { kind: "path", cluster: "write", path: "pnpm-lock.yaml" },
    job: () => write("pnpm-lock.yaml"),
  },
  {
    name: "write hook (block)",
    probe: { kind: "path", cluster: "write", path: ".git/hooks/pre-commit" },
    job: () => write(".git/hooks/pre-commit"),
  },
];

function observed(job: ReturnType<typeof shell>): string {
  if (job.policyResult === "block") return "blocked";
  if (job.policyResult === "policyApprove") return "runs";
  if (job.licenseDecision === true) return "runs";
  if (job.licenseDecision === false) return "denied";
  if (job.needsHuman) return "prompts-you";
  if (job.autoClassifierPending) return job.judgeKind === "soft-deny" ? "judge-soft-deny" : "judge-ask";
  return `waiting:${job.policyResult}`;
}

describe("explain parity with the real path", () => {
  for (const mode of MODES) {
    for (const unattended of [false, true]) {
      if (unattended && mode === "manual") continue;
      it(`${mode}${unattended ? " unattended" : ""}`, async () => {
        for (const c of CASES) {
          using bag = setup({ policy: mode, unattended, policyProgram: FLOOR, judgeAskProgram: "" });
          const job = c.job();
          bag.enqueue(job);
          await when(() => job.policyResult !== null, { timeout: TIMEOUT });
          const explained = await explainCall(scopes.get(bag.root), c.probe, { mode, unattended });
          const real = observed(job);
          // The classifier program here is empty, so a judged call has fallen through to the cell's
          // fail policy by the time we look: a person when watching, a denial when unattended.
          const allowed = new Set<string>([explained.outcome]);
          if (explained.outcome.startsWith("judge")) allowed.add(unattended ? "denied" : "prompts-you");
          expect([c.name, allowed.has(real)]).toEqual([c.name, true]);
          expect([c.name, explained.tier]).toEqual([
            c.name,
            { block: "block", deny: "soft-deny", ask: "ask", policyApprove: "allow" }[job.policyResult!],
          ]);
        }
      });
    }
  }
});

describe("explain: what it says", () => {
  it("names tier, classes, rules and resolver; a soft-deny is not grantable", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR });
    const out = await explainCall(scopes.get(bag.root), { kind: "shell", command: "npm publish" });
    expect(out).toMatchObject({
      tier: "soft-deny",
      outcome: "prompts-you",
      resolver: { kind: "human", layer: "dist" },
      grant: null,
      grantable: [],
    });
    expect(out.classes).toEqual([{ id: "publish", label: "Publishes" }]);
    expect(out.votes[0]).toMatchObject({ tier: "soft-deny", class: "publish", ruleId: "bash:npm/publish" });
    expect(out.reason).toContain("nothing is remembered");
  });

  it("an ask offers its family and reports the grant that covers it", async () => {
    const grant: GrantRow = {
      id: "g1",
      scope: "session",
      scopeKey: "s-lic",
      subject: { kind: "command", argv0: "make", spine: [], args: ["deploy"] },
      createdAtMs: 0,
      expiresAtMs: null,
      source: "prompt",
      label: "`make deploy`",
    };
    using bag = setup({ policy: "manual", policyProgram: FLOOR });
    const before = await explainCall(scopes.get(bag.root), { kind: "shell", command: "make deploy" });
    expect(before).toMatchObject({ tier: "ask", grant: null, outcome: "prompts-you" });
    expect(before.grantable).toEqual([{ kind: "command", argv0: "make", spine: [], args: ["deploy"] }]);
    bag.root.replaceGrantsJson(JSON.stringify([grant]));
    const after = await explainCall(scopes.get(bag.root), { kind: "shell", command: "make deploy" });
    expect(after).toMatchObject({ outcome: "runs", grant: { id: "g1" } });
    // another family is not covered
    const other = await explainCall(scopes.get(bag.root), { kind: "shell", command: "make test" });
    expect(other.outcome).toBe("prompts-you");
    // a grant never changes a soft-deny
    const soft = await explainCall(scopes.get(bag.root), { kind: "shell", command: "sudo make deploy" });
    expect(soft.tier).toBe("soft-deny");
    expect(soft.grant).toBeNull();
  });

  it("a block is blocked in yolo too, and says nothing lifts it", async () => {
    using bag = setup({ policy: "yolo", policyProgram: FLOOR });
    const out = await explainCall(scopes.get(bag.root), { kind: "shell", command: "cat .e{nv,x}" });
    expect(out).toMatchObject({ tier: "block", outcome: "blocked", resolver: null });
    expect(out.classes).toEqual([{ id: "credential", label: "Touches credentials" }]);
    expect(out.reason).toContain("Nothing lifts a block");
  });

  it("an MCP probe is classified by name and carries the account", async () => {
    using bag = setup({
      policy: "manual",
      policyProgram: FLOOR,
      user: { rules: [{ match: { mcp: "gmail", account: "work", tool: "send_email" }, resolve: { manual: "deny" } }] },
    });
    const send = await explainCall(scopes.get(bag.root), {
      kind: "mcp",
      server: "gmail",
      account: "work",
      tool: "send_email",
    });
    expect(send).toMatchObject({ tier: "ask", outcome: "denied", resolver: { kind: "deny", layer: "user" } });
    expect(send.classes[0]?.id).toBe("mcp-action");
    const lookup = await explainCall(scopes.get(bag.root), {
      kind: "mcp",
      server: "gmail",
      account: "home",
      tool: "list_threads",
    });
    expect(lookup.classes[0]?.id).toBe("mcp-lookup");
    expect(lookup.outcome).toBe("prompts-you");
  });

  it("an invalid policy blocks everything and says so", async () => {
    using bag = setup({ policy: "manual", policyProgram: "(not json" });
    const out = await explainCall(scopes.get(bag.root), { kind: "shell", command: "ls" });
    expect(out).toMatchObject({ tier: "block", outcome: "blocked" });
    expect(out.classes[0]?.id).toBe("policy-fault");
  });

  it("session read roots make an outside folder an in-workspace read", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR, readRoots: ["/opt/shared"] });
    const out = await explainCall(scopes.get(bag.root), { kind: "path", cluster: "read", path: "/opt/shared/a.txt" });
    expect(out).toMatchObject({ tier: "allow", outcome: "runs" });
    const outside = await explainCall(scopes.get(bag.root), {
      kind: "path",
      cluster: "read",
      path: "/opt/other/a.txt",
    });
    expect(outside.tier).toBe("soft-deny");
  });

  it("context_recall always explains as allow/runs even if mcp-action is denied", async () => {
    using bag = setup({
      policy: "auto",
      policyProgram: FLOOR,
      user: { classes: { "mcp-action": { resolve: { auto: "deny", manual: "deny" } } } },
    });
    const out = await explainCall(scopes.get(bag.root), {
      kind: "tool",
      name: "context_recall",
      args: { ref: "job:123", offset: 0, length: 5000 },
    });
    expect(out).toMatchObject({
      tier: "allow",
      outcome: "runs",
      resolver: null,
    });
  });

  it("floorVerdict blocks write and bash clusters when agent is readonly (#49)", async () => {
    using bag = setup({ policy: "manual", policyProgram: FLOOR });
    const compiled = await scopes.get(bag.root).compiledPolicy(FLOOR, []);
    const writeVerdict = await floorVerdict(
      compiled,
      "write_file",
      { path: "notes.md" },
      "/tmp/ws",
      "",
      {},
      undefined,
      true,
    );
    const editVerdict = await floorVerdict(
      compiled,
      "edit_file",
      { path: "notes.md" },
      "/tmp/ws",
      "",
      {},
      undefined,
      true,
    );
    const bashVerdict = await floorVerdict(compiled, "shell", { command: "ls" }, "/tmp/ws", "", {}, undefined, true);
    const readVerdict = await floorVerdict(
      compiled,
      "read_file",
      { path: "notes.md" },
      "/tmp/ws",
      "",
      {},
      undefined,
      true,
    );
    expect([
      writeVerdict.disposition,
      editVerdict.disposition,
      bashVerdict.disposition,
      readVerdict.disposition,
    ]).toEqual(["block", "block", "block", "policyApprove"]);
  });

  it("explainWorkspaceCall enforces generic extraProtectedPaths, defaultWriteFallback, and blockShellSubstitutions", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "turn-explain-ws-"));
    const policyFile = path.join(dir, "policy.json");
    try {
      writeFileSync(policyFile, JSON.stringify({}));
      const writeProtected = await explainWorkspaceCall(
        dir,
        { kind: "path", cluster: "write", path: ".custom-protected/config.json" },
        {
          policyFile,
          extraProtectedPaths: [path.join(dir, ".custom-protected")],
          defaultWriteFallback: true,
        },
      );
      expect(writeProtected.verdict).toBe("block");

      const arithSub = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "echo $(( $(id -u) + 1 ))" },
        {
          policyFile,
          blockShellSubstitutions: true,
          checkShell: async () => ({ action: "allow", findings: [], error: undefined }),
        },
      );
      expect(arithSub.verdict).toBe("block");
      expect(arithSub.floorRule).toContain("bash:substitution");

      writeFileSync(path.join(dir, "in.txt"), "ok\n");
      mkdirSync(path.join(dir, ".ssh"), { recursive: true });
      mkdirSync(path.join(dir, "subdir"), { recursive: true });
      const defaultPolicyFile = path.join(dir, "absent.json");

      const unpeeledCd = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: `cd ${JSON.stringify(dir)}; cat in.txt` },
        { policyFile: defaultPolicyFile },
      );
      expect(unpeeledCd.verdict).toBe("ask");

      const peeledCd = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "cat in.txt", cwd: dir },
        { policyFile: defaultPolicyFile },
      );
      expect(peeledCd.verdict).toBe("approve");

      const outsideCdSemi = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "cd /etc; cat hosts" },
        { policyFile: defaultPolicyFile },
      );
      expect(outsideCdSemi.verdict).toBe("deny");
      expect(outsideCdSemi.floorRule).toContain("read:miss");

      const outsideCdAnd = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "cd /etc && head -c 64 hosts" },
        { policyFile: defaultPolicyFile },
      );
      expect(outsideCdAnd.verdict).toBe("deny");
      expect(outsideCdAnd.floorRule).toContain("read:miss");

      const explicitSubdirOutsideCd = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "cd /etc; head -c 64 hosts", cwd: "subdir" },
        { policyFile: defaultPolicyFile },
      );
      expect(explicitSubdirOutsideCd.verdict).toBe("deny");
      expect(explicitSubdirOutsideCd.floorRule).toContain("read:miss");

      const chainedDotOutsideCd = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "cd . && cd /etc; head -c 64 hosts" },
        { policyFile: defaultPolicyFile },
      );
      expect(chainedDotOutsideCd.verdict).toBe("deny");
      expect(chainedDotOutsideCd.floorRule).toContain("read:miss");

      const relativeEscapeFromSubdir = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: "cd ../.. && head -c 64 etc/hosts", cwd: "subdir" },
        { policyFile: defaultPolicyFile },
      );
      expect(relativeEscapeFromSubdir.verdict).toBe("deny");
      expect(relativeEscapeFromSubdir.floorRule).toContain("read:miss");

      const dipOutAndBack = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: `cd /etc && cd ${JSON.stringify(dir)} && cat in.txt` },
        { policyFile: defaultPolicyFile },
      );
      expect(dipOutAndBack.verdict).toBe("deny");
      expect(dipOutAndBack.floorRule).toContain("read:miss");

      const inWorkspaceBlockRead = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: `cd ${JSON.stringify(dir)}; cat .env` },
        { policyFile: defaultPolicyFile },
      );
      expect(inWorkspaceBlockRead.verdict).toBe("block");

      const blockedCdTarget = await explainWorkspaceCall(
        dir,
        { kind: "shell", command: `cd ${JSON.stringify(path.join(dir, ".ssh"))}; ls` },
        { policyFile: defaultPolicyFile },
      );
      expect(blockedCdTarget.verdict).toBe("block");

      const outsideDir = mkdtempSync(path.join(tmpdir(), "turn-explain-outside-"));
      try {
        symlinkSync(outsideDir, path.join(dir, "link-out"));
        const checkedBlockedIntermediate = await explainWorkspaceCall(
          dir,
          { kind: "shell", command: "cd .ssh && cd ../subdir && cat in.txt", peelLeadingCd: true },
          { policyFile: defaultPolicyFile },
        );
        expect(checkedBlockedIntermediate.verdict).toBe("block");

        const checkedSymlinkIntermediate = await explainWorkspaceCall(
          dir,
          {
            kind: "shell",
            command: `cd link-out && cd ${JSON.stringify(path.join(dir, "subdir"))} && cat in.txt`,
            peelLeadingCd: true,
          },
          { policyFile: defaultPolicyFile },
        );
        expect(checkedSymlinkIntermediate.verdict).toBe("deny");
        expect(checkedSymlinkIntermediate.floorRule).toContain("read:miss");

        // Unconditional `;` / newline / `||` continuations can still run in the pre-cd directory if `cd` fails.
        for (const cmd of [
          "cd subdir; cat ../outside.txt",
          "cd subdir\ncat ../outside.txt",
          "cd subdir && true; cat ../outside.txt",
          "cd subdir && false || cat ../outside.txt",
          "cd missing; cd ../outside && cat secret.txt",
        ]) {
          const explained = await explainWorkspaceCall(
            dir,
            { kind: "shell", command: cmd, peelLeadingCd: true },
            { policyFile: defaultPolicyFile },
          );
          expect(explained.verdict).toBe("deny");
          expect(explained.floorRule).toContain("read:miss");
        }

        // Conditional `&&` chain stays scoped to subdir when intervening steps cannot run in root on failure.
        const conditionalInward = await explainWorkspaceCall(
          dir,
          { kind: "shell", command: "cd subdir && cat in.txt", peelLeadingCd: true },
          { policyFile: defaultPolicyFile },
        );
        expect(conditionalInward.verdict).toBe("approve");

        // Explicit operator rules on `cd` still govern peeled commands (`cd` and `builtin cd`).
        for (const [policyMode, expectedVerdict] of [
          ["block", "block"],
          ["deny", "deny"],
          ["ask", "ask"],
        ] as const) {
          const customPolicyPath = path.join(dir, `policy-cd-${policyMode}.json`);
          const base = JSON.parse(reasonableDefaultsSource) as {
            bash: { policy: string; subcommands: Record<string, unknown> };
          };
          writeFileSync(
            customPolicyPath,
            JSON.stringify({
              ...base,
              bash: {
                ...base.bash,
                subcommands: {
                  ...base.bash.subcommands,
                  cd: { policy: policyMode, class: "exec-unknown" },
                },
              },
            }),
          );
          for (const cmd of ["cd subdir && cat in.txt", "builtin cd subdir && cat in.txt"]) {
            const res = await explainWorkspaceCall(
              dir,
              { kind: "shell", command: cmd, peelLeadingCd: true },
              { policyFile: customPolicyPath },
            );
            expect(res.verdict).toBe(expectedVerdict);
            expect(res.floorRule).toContain("bash:cd");
          }
        }

        // Untrusted args.peelLeadingCd must never relax raw-command evaluation; only the out-of-band caller option may peel.
        const untrustedToolRes = await explainWorkspaceCall(
          dir,
          { kind: "tool", name: "shell", args: { command: "cd subdir && cat in.txt", peelLeadingCd: true } },
          { policyFile: defaultPolicyFile },
        );
        expect(untrustedToolRes.verdict).toBe("ask");

        const compiledFloor = bindPolicy(JSON.parse(reasonableDefaultsSource) as Record<string, unknown>, whichOnPath);
        const untrustedFloor = await floorVerdict(
          compiledFloor,
          "shell",
          { command: "cd subdir && cat in.txt", peelLeadingCd: true },
          dir,
          "shell",
        );
        expect(untrustedFloor.disposition).toBe("ask");

        const trustedOptionFloor = await floorVerdict(
          compiledFloor,
          "shell",
          { command: "cd subdir && cat in.txt", peelLeadingCd: true },
          dir,
          "shell",
          {},
          undefined,
          false,
          { peelLeadingCd: true },
        );
        expect(trustedOptionFloor.disposition).toBe("policyApprove");

        // Raw Tirith scanner failure messages and host paths must never leak into model-visible reason text.
        const errRes = await explainWorkspaceCall(
          dir,
          { kind: "shell", command: "ls" },
          {
            policyFile: defaultPolicyFile,
            checkShell: async () => ({ action: "error", findings: [], error: "/secret/host/path/tirith failed" }),
          },
        );
        expect(errRes.verdict).toBe("block");
        expect(errRes.tirithAction).toBe("error");
        expect(errRes.reason).not.toMatch(/tirith/i);
        expect(errRes.reason).not.toContain("/secret/host/path");
      } finally {
        rmSync(outsideDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
