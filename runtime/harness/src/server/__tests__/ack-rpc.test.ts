/**
 * needsAcknowledgement over HTTP oRPC v2 + Electric lanes: pending_approvals,
 * runtime.approvals.decide, control.grants.{create,revoke}, runtime.policy.explain,
 * and Electric grants lane.
 */
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import type { PendingApprovalRow, StoredGrantRow } from "@inhuman.tools/harness-contract/schema";
import { SessionSystemPrompt, SessionTurn, SystemToolJob } from "@inhuman.tools/harness-model";
import { createLocalShapeTransport, LiveShape } from "@inhuman.tools/scope-plane";
import { runInAction, when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients, isRpcContractError } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";
import type { SessionDaemon } from "../daemon/session/SessionDaemon.js";

const TIMEOUT = 8_000;

async function open(flags: unknown[]) {
  const kernel = new KernelDaemon(await realpath(await mkdtemp(join(tmpdir(), "harness-ack-k-"))));
  await kernel.ready;
  kernel.adjustConfig((config) => {
    config.authorization = { acknowledge: flags } as never;
  });
  const path = await realpath(await mkdtemp(join(tmpdir(), "harness-ack-p-")));
  const project = new ProjectDaemon(kernel, path);
  await project.ready;
  const session = await project.session("s1");
  const clients = createKernelTestClients(kernel);
  const transport = createLocalShapeTransport(kernel.laneHub);
  const keepAlive = { onDelta: () => undefined };
  const pendingShape = new LiveShape<string, PendingApprovalRow>(
    "pending_approvals",
    { sessionId: "s1" },
    "approvalId",
    undefined,
    transport,
    keepAlive,
  );
  const grantsShape = new LiveShape<string, StoredGrantRow>(
    "grants",
    { kind: "grant" },
    "id",
    undefined,
    transport,
    keepAlive,
  );
  const acksShape = new LiveShape<string, StoredGrantRow>(
    "grants",
    { kind: "ack" },
    "id",
    undefined,
    transport,
    keepAlive,
  );
  await Promise.all([pendingShape.ready(), grantsShape.ready(), acksShape.ready()]);
  onTestFinished(() => {
    pendingShape.dispose();
    grantsShape.dispose();
    acksShape.dispose();
    clients.dispose();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  await when(() => session.root.authorizationUserJson !== "", { timeout: TIMEOUT });
  return { session, project, kernel, clients, pendingShape, grantsShape, acksShape };
}

let n = 0;
function call(session: SessionDaemon, command: string): SystemToolJob {
  n += 1;
  const job = new SystemToolJob({ toolCallId: `c${n}`, name: "shell", argsJson: JSON.stringify({ command }) });
  runInAction(() => {
    session.root.head = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`go`, queue: [job] });
  });
  return job;
}

const STATUS = { match: { command: ["git", "status"] }, why: "status is audited" };

describe("ack over RPC", () => {
  it("an allowed call waits; pending_approvals lane describes it; approvals.decide lets it run", async () => {
    const { session, kernel, clients, pendingShape } = await open([STATUS]);
    const job = call(session, "git status");
    await when(() => job.policyResult !== null, { timeout: TIMEOUT });
    expect([job.policyResult, job.ackState, job.licenseDecision, job.needsHuman]).toEqual([
      "policyApprove",
      "pending",
      null,
      true,
    ]);

    await kernel.flushSession(session.doc);
    await when(() => pendingShape.rows.size === 1, { timeout: TIMEOUT });
    const [request] = pendingShape.list;
    expect(request).toMatchObject({
      approvalId: job.uuid,
      sessionId: "s1",
      kind: "ack",
      tool: "shell",
      object: "confirm shell command?",
      summary: "confirm shell command?",
      detail: '{"command":"git status"}',
    });
    expect(JSON.parse(request!.flagsJson)).toEqual([
      { label: "`git status`", why: "status is audited", layer: "user" },
    ]);
    expect(JSON.parse(request!.verdictJson)).toMatchObject({ tier: "allow", licensedBy: "floor" });
    expect(JSON.parse(request!.ackOptionsJson)).toEqual([
      {
        subject: { kind: "command", argv0: "git", spine: ["status"], args: [] },
        label: expect.any(String),
      },
    ]);

    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: job.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: true });
    expect([job.ackState, job.humanApprove, job.licenseDecision]).toEqual(["satisfied", null, true]);
    await when(() => pendingShape.rows.size === 0, { timeout: TIMEOUT });
  });

  it("remembering at project scope stores a seven-day ack that covers the next call; grants.revoke asks again", async () => {
    const { session, kernel, clients, grantsShape, acksShape } = await open([STATUS]);
    const first = call(session, "git status");
    await when(() => first.ackState === "pending", { timeout: TIMEOUT });
    const subject = first.ackOptions[0]!.subject;
    const before = Date.now();
    const result = await clients.runtime.approvals.decide({
      sessionId: "s1",
      approvalId: first.uuid,
      decision: "allow",
      ackGrant: { scope: "project", subject },
    });
    expect(result).toMatchObject({
      settled: true,
      ackId: expect.any(String),
      ack: { kind: "ack", scope: "project", scopeKey: session.root.path },
    });
    expect(result.ack!.expiresAtMs).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    // grants lane filtered by kind="grant" shows grants, kind="ack" shows acks
    expect(kernel.persistentGrants()).toHaveLength(1);
    await when(() => acksShape.rows.size === 1, { timeout: TIMEOUT });
    expect(grantsShape.rows.size).toBe(0);
    expect(acksShape.list.map((row) => row.id)).toEqual([result.ack!.id]);

    const second = call(session, "git status");
    await when(() => second.policyResult !== null, { timeout: TIMEOUT });
    expect([second.ackState, second.ackedBy, second.licenseDecision]).toEqual(["satisfied", result.ack!.id, true]);

    await expect(clients.control.grants.revoke({ grantId: result.ack!.id })).resolves.toEqual({ revoked: true });
    await when(() => acksShape.rows.size === 0, { timeout: TIMEOUT });

    const third = call(session, "git status");
    await when(() => third.policyResult !== null, { timeout: TIMEOUT });
    expect([third.ackState, third.licenseDecision]).toEqual(["pending", null]);
  });

  it("a session-scope ack ends with the session and is not shared", async () => {
    const { session, clients, acksShape } = await open([STATUS]);
    const first = call(session, "git status");
    await when(() => first.ackState === "pending", { timeout: TIMEOUT });
    const result = await clients.runtime.approvals.decide({
      sessionId: "s1",
      approvalId: first.uuid,
      decision: "allow",
      ackGrant: { scope: "session", subject: first.ackOptions[0]!.subject },
    });
    expect(result.ack).toMatchObject({ expiresAtMs: null, scopeKey: "s1" });
    await when(() => acksShape.has(result.ack!.id), { timeout: TIMEOUT });
    expect(acksShape.get(result.ack!.id)).toMatchObject({ scope: "session", sessionId: "s1", kind: "ack" });

    const next = call(session, "git status");
    await when(() => next.policyResult !== null, { timeout: TIMEOUT });
    expect(next.ackState).toBe("satisfied");
  });

  it("a refusal is a human denial: the call is denied with no policy code, the comment is kept", async () => {
    const { session, clients } = await open([STATUS]);
    const job = call(session, "git status");
    await when(() => job.ackState === "pending", { timeout: TIMEOUT });
    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: job.uuid,
        decision: "deny",
        comment: "not now",
      }),
    ).resolves.toEqual({ settled: true });
    expect([job.ackState, job.humanApprove, job.licenseDetail, job.approvalComment]).toEqual([
      "refused",
      false,
      { decision: false, code: null },
      "not now",
    ]);
  });

  it("refuses what it should: unknown job, already answered, a subject it did not offer, an unavailable scope", async () => {
    const { session, project, clients } = await open([STATUS]);
    const other = await project.session("other");
    onTestFinished(() => other[Symbol.dispose]());
    const job = call(session, "git status");
    await when(() => job.ackState === "pending", { timeout: TIMEOUT });
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: "nope", decision: "allow" }),
    ).resolves.toEqual({ settled: false, reason: "not-pending" });
    await expect(
      clients.runtime.approvals.decide({ sessionId: "other", approvalId: job.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: false, reason: "not-pending" });
    const missingSessionErr = await clients.runtime.approvals
      .decide({ sessionId: "does-not-exist", approvalId: job.uuid, decision: "allow" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(missingSessionErr)).toBe(true);
    expect(missingSessionErr).toMatchObject({ code: "NOT_FOUND" });

    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: job.uuid,
        decision: "allow",
        ackGrant: { scope: "global", subject: { kind: "command", argv0: "git", spine: [], args: [] } },
      }),
    ).resolves.toEqual({ settled: false, reason: "subject-not-offered" });
    // a class ack is not on offer for a command flag
    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: job.uuid,
        decision: "allow",
        ackGrant: { scope: "global", subject: { kind: "class", class: "publish" } },
      }),
    ).resolves.toEqual({ settled: false, reason: "subject-not-offered" });
    // this session is not a bot
    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: job.uuid,
        decision: "allow",
        ackGrant: { scope: "bot", subject: job.ackOptions[0]!.subject },
      }),
    ).resolves.toEqual({ settled: false, reason: "scope-unavailable" });
    expect(job.ackState).toBe("pending");
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: job.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: true });
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: job.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: false, reason: "not-pending" });
  });

  it("a combined ask + ack is one prompt: approvals.decide allow settles both, and ackGrant remembers the ack", async () => {
    const { session, kernel, clients, pendingShape } = await open([
      { match: { command: ["make", "deploy"] }, why: "deploys are audited" },
    ]);
    const job = call(session, "make deploy");
    await when(() => job.policyResult === "ask", { timeout: TIMEOUT });
    expect([job.ackState, job.needsHuman, job.baseLicenseDetail.decision]).toEqual(["pending", true, null]);
    await kernel.flushSession(session.doc);
    await when(() => pendingShape.rows.size === 1, { timeout: TIMEOUT });
    const [pending] = pendingShape.list;
    expect(pending!.kind).toBe("combined");
    expect(JSON.parse(pending!.verdictJson)).toMatchObject({ tier: "ask", licensedBy: "pending" });
    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: job.uuid,
        decision: "allow",
        ackGrant: { scope: "global", subject: job.ackOptions[0]!.subject },
      }),
    ).resolves.toMatchObject({ settled: true, ackId: expect.any(String) });
    expect([job.humanApprove, job.ackState]).toEqual([true, "satisfied"]);
    expect(kernel.persistentGrants().map((row) => row.kind)).toEqual(["ack"]);
  });

  it("answering a combined prompt without ackGrant settles both the ask and the ack", async () => {
    const { session, clients } = await open([{ match: { command: ["make", "deploy"] } }]);
    const job = call(session, "make deploy");
    await when(() => job.policyResult === "ask", { timeout: TIMEOUT });
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: job.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: true });
    expect([job.humanApprove, job.ackState, job.licenseDecision]).toEqual([true, "satisfied", true]);
  });

  it("a block is never listed or answerable, flagged or not", async () => {
    const { session, kernel, clients, pendingShape } = await open([{ match: { command: ["cat"] } }]);
    const job = call(session, "cat .env");
    await when(() => job.policyResult === "block", { timeout: TIMEOUT });
    expect([job.ackState, job.licenseDecision]).toEqual(["none", false]);
    await kernel.flushSession(session.doc);
    expect(pendingShape.rows.size).toBe(0);
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: job.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: false, reason: "not-pending" });
  });

  it("settings can store an ack (class subjects are for acks only)", async () => {
    const { clients, acksShape } = await open([]);
    const subject = { kind: "class", class: "publish" } as const;
    await expect(clients.control.grants.create({ scope: "global", subject })).resolves.toEqual({
      ok: false,
      reason: "subject-not-allowed",
    });
    const added = await clients.control.grants.create({ kind: "ack", scope: "global", subject });
    expect(added).toMatchObject({
      ok: true,
      row: { kind: "ack", expiresAtMs: null, source: "settings" },
    });
    await when(() => acksShape.rows.size === 1, { timeout: TIMEOUT });
    expect(acksShape.list[0]).toMatchObject({ kind: "ack", scope: "global" });
  });

  it("policy.explain reports the flag and, once acknowledged, the stored ack", async () => {
    const { clients } = await open([STATUS]);
    const probe = { kind: "shell", command: "git status" } as const;
    await expect(clients.runtime.policy.explain({ sessionId: "s1", probe })).resolves.toMatchObject({
      tier: "allow",
      outcome: "prompts-you",
      ack: { flags: [{ label: "`git status`" }], satisfiedBy: null },
    });
    await expect(clients.runtime.policy.explain({ sessionId: "s1", probe, unattended: true })).resolves.toMatchObject({
      outcome: "denied",
    });
    await clients.control.grants.create({
      kind: "ack",
      scope: "session",
      scopeKey: "s1",
      subject: { kind: "command", argv0: "git", spine: ["status"], args: [] },
    });
    await expect(clients.runtime.policy.explain({ sessionId: "s1", probe })).resolves.toMatchObject({
      outcome: "runs",
      ack: { satisfiedBy: { kind: "ack" } },
    });
  });
});
