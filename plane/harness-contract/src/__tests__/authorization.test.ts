import { describe, expect, it } from "vitest";

import {
  approvalDecideInput,
  approvalDecideOutput,
  askStoreInput,
  controlContract,
  grantCreateInput,
  grantCreateOutput,
  grantRowSchema,
  grantSubjectSchema,
  grantsLaneParamsSchema,
  kernelPatchConfigInput,
  pendingApprovalsLaneParamsSchema,
  policyExplainOutput,
  policyProbeSchema,
  runtimeContract,
  sessionPolicyClassModeInput,
  sessionPolicyExplainInput,
  sessionPolicyModeInput,
} from "../index.js";

const row = {
  id: "g1",
  scope: "project" as const,
  scopeKey: "/p",
  subject: { kind: "command" as const, argv0: "git", spine: ["push"], args: [] },
  createdAtMs: 1,
  expiresAtMs: 2,
  source: "prompt" as const,
  label: "git push",
};

describe("policy v2 HTTP oRPC + LiveShape contract", () => {
  it("legacy autoAllow / kernel.config / session.config wire surfaces are gone", () => {
    const runtimeKeys = JSON.stringify(Object.keys(runtimeContract));
    const controlKeys = JSON.stringify(Object.keys(controlContract));
    expect(runtimeKeys).not.toContain("autoAllow");
    expect(controlKeys).not.toContain("autoAllow");
    expect(controlContract.kernel).not.toHaveProperty("config");
    expect(runtimeContract.sessions).not.toHaveProperty("config");
    expect(kernelPatchConfigInput.safeParse({ defaultPermissionMode: "auto" }).success).toBe(true);
    expect(kernelPatchConfigInput.safeParse({ authorization: { yolo: {} } }).success).toBe(true);
  });

  it("approvals.decide validates explicit decision, grant/ackGrant store, and rejects forged approval fields", () => {
    const base = { sessionId: "s1", approvalId: "a1", decision: "allow" as const };
    const grant = { scope: "project" as const, subject: row.subject, ttlMs: 60_000 };
    expect(approvalDecideInput.parse({ ...base, grant }).grant).toEqual(grant);
    expect(approvalDecideInput.safeParse({ ...base, grant: { ...grant, scope: "forever" } }).success).toBe(false);
    expect(approvalDecideInput.safeParse({ ...base, grant: { ...grant, ttlMs: null } }).success).toBe(true);
    expect(approvalDecideInput.safeParse({ ...base, grant: { ...grant, extra: 1 } }).success).toBe(false);

    // Ack hiding stays strictly closed and forbids client-forged ackState / humanApprove stamps.
    expect(
      approvalDecideInput.parse({
        sessionId: "s1",
        approvalId: "a1",
        decision: "deny",
        hideMcpTool: "always",
      }).hideMcpTool,
    ).toBe("always");
    expect(
      approvalDecideInput.safeParse({
        sessionId: "s1",
        approvalId: "a1",
        decision: "deny",
        hideMcpTool: "forever",
      }).success,
    ).toBe(false);
    expect(approvalDecideInput.safeParse({ ...base, ackState: "satisfied" }).success).toBe(false);
    expect(approvalDecideInput.safeParse({ ...base, humanApprove: true }).success).toBe(false);

    expect(approvalDecideOutput.safeParse({ settled: false, reason: "soft-deny-not-storable" }).success).toBe(true);
    expect(approvalDecideOutput.safeParse({ settled: false, reason: "block" }).success).toBe(true);
  });

  it("grant subjects are closed families and grants.create validates scopes", () => {
    expect(grantSubjectSchema.safeParse(row.subject).success).toBe(true);
    expect(grantSubjectSchema.safeParse({ kind: "cluster", cluster: "bash" }).success).toBe(false);
    expect(grantSubjectSchema.safeParse({ kind: "command", argv0: "", spine: [], args: [] }).success).toBe(false);
    expect(grantSubjectSchema.safeParse({ kind: "mcp", server: "gmail", account: "work", tool: "send" }).success).toBe(
      true,
    );
    expect(grantSubjectSchema.safeParse({ kind: "class", class: "publish" }).success).toBe(true);
    expect(grantSubjectSchema.safeParse({ kind: "class", class: "risky" }).success).toBe(false);

    expect(grantRowSchema.safeParse(row).success).toBe(true);
    expect(grantRowSchema.safeParse({ ...row, kind: "ack" }).success).toBe(true);
    expect(grantRowSchema.safeParse({ ...row, kind: "maybe" }).success).toBe(false);
    expect(grantRowSchema.safeParse({ ...row, scope: "machine" }).success).toBe(false);

    expect(grantCreateInput.safeParse({ scope: "global", subject: row.subject }).success).toBe(true);
    expect(grantCreateInput.safeParse({ kind: "ack", scope: "project", subject: row.subject }).success).toBe(true);
    expect(grantCreateInput.safeParse({ scope: "global", subject: row.subject, ttlMs: 0 }).success).toBe(false);
    expect(grantCreateOutput.safeParse({ ok: false, reason: "fenced-path" }).success).toBe(true);
    expect(
      askStoreInput.safeParse({ scope: "bot", subject: { kind: "tool", name: "Edit" }, ttlMs: null }).success,
    ).toBe(true);
  });

  it("policy.explain validates typed probe input and dry-run explanation output", () => {
    expect(
      sessionPolicyExplainInput.safeParse({
        sessionId: "s1",
        probe: { kind: "shell", command: "npm publish" },
      }).success,
    ).toBe(true);
    expect(policyProbeSchema.safeParse({ kind: "path", cluster: "exec", path: "x" }).success).toBe(false);
    expect(
      sessionPolicyExplainInput.safeParse({
        sessionId: "s1",
        probe: { kind: "shell", command: "ls" },
        mode: "full",
      }).success,
    ).toBe(false);

    const out = {
      tier: "soft-deny",
      classes: [{ id: "publish", label: "Publishes" }],
      votes: [{ tier: "soft-deny", class: "publish", ruleId: "bash:npm/publish" }],
      resolver: { kind: "judge", layer: "dist", onDeny: "human", onFail: "human" },
      grant: null,
      grantable: [],
      ack: null,
      outcome: "judge-soft-deny",
      reason: "r",
    };
    expect(policyExplainOutput.safeParse(out).success).toBe(true);
    expect(policyExplainOutput.safeParse({ ...out, tier: "deny" }).success).toBe(false);
    expect(policyExplainOutput.safeParse({ ...out, classes: [{ id: "risky", label: "x" }] }).success).toBe(false);
  });

  it("mounts policy, approval, and grant mutations cleanly across runtime and control planes", () => {
    expect(runtimeContract.policy.setMode["~orpc"].route).toMatchObject({
      method: "PUT",
      path: "/runtime/sessions/{sessionId}/policy/mode",
    });
    expect(runtimeContract.policy.setClassMode["~orpc"].route).toMatchObject({
      method: "PUT",
      path: "/runtime/sessions/{sessionId}/policy/classes/{classId}",
    });
    expect(runtimeContract.policy.explain["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/runtime/sessions/{sessionId}/policy/explain",
    });
    expect(runtimeContract.approvals.decide["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/runtime/sessions/{sessionId}/approvals/{approvalId}/decide",
    });
    expect(controlContract.grants.create["~orpc"].route).toMatchObject({
      method: "POST",
      path: "/control/grants",
    });
    expect(controlContract.grants.revoke["~orpc"].route).toMatchObject({
      method: "DELETE",
      path: "/control/grants/{grantId}",
    });

    expect(sessionPolicyModeInput.safeParse({ sessionId: "s1", mode: "auto" }).success).toBe(true);
    expect(sessionPolicyClassModeInput.safeParse({ sessionId: "s1", classId: "publish", mode: "always" }).success).toBe(
      true,
    );
    expect(pendingApprovalsLaneParamsSchema.safeParse({ sessionId: "s1" }).success).toBe(true);
    expect(grantsLaneParamsSchema.safeParse({ kind: "ack", scope: "project" }).success).toBe(true);
  });
});
