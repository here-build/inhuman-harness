/**
 * Policy v2 over HTTP oRPC v2 + Electric lanes: `runtime.policy.{explain,setMode,setClassMode}`,
 * `control.projects.setClassMode`, `runtime.approvals.decide` with `grant`, `control.grants.{create,revoke}`,
 * Electric `grants` / `pending_approvals` lanes, the project layer, and a bot's permission mode.
 */
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import type { PendingApprovalRow, ProjectRow, StoredGrantRow } from "@inhuman.tools/harness-contract/schema";
import { parseGrantRows, SessionSystemPrompt, SessionTurn, SystemToolJob } from "@inhuman.tools/harness-model";
import { InhumanPlugin, SHELL_CHUNK_TOOL_NAME } from "@inhuman.tools/plugin-sdk";
import { createLocalShapeTransport, LiveShape } from "@inhuman.tools/scope-plane";
import { runInAction, when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients, isRpcContractError } from "./rpc-test-helper.js";
import { botPermissionMode } from "../daemon/bots/bot-mode.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";
import { readProjectAuthorization } from "../daemon/session/project-authorization.js";
import type { SessionDaemon } from "../daemon/session/SessionDaemon.js";

const TIMEOUT = 8_000;

async function open() {
  const kernel = new KernelDaemon(await realpath(await mkdtemp(join(tmpdir(), "harness-pol-k-"))));
  await kernel.ready;
  const path = await realpath(await mkdtemp(join(tmpdir(), "harness-pol-p-")));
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
  const grantsShape = new LiveShape<string, StoredGrantRow>("grants", {}, "id", undefined, transport, keepAlive);
  const projectsShape = new LiveShape<string, ProjectRow>("projects", {}, "projectId", undefined, transport, keepAlive);
  await Promise.all([pendingShape.ready(), grantsShape.ready(), projectsShape.ready()]);
  onTestFinished(() => {
    pendingShape.dispose();
    grantsShape.dispose();
    projectsShape.dispose();
    clients.dispose();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  return { session, kernel, project, path, clients, pendingShape, grantsShape, projectsShape };
}

function ask(session: SessionDaemon, command: string, id = "c1"): SystemToolJob {
  const job = new SystemToolJob({ toolCallId: id, name: "shell", argsJson: JSON.stringify({ command }) });
  runInAction(() => {
    session.root.head = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`go`, queue: [job] });
  });
  return job;
}

describe("policy v2 over the daemon", () => {
  it("policy.explain answers tier, class, resolver and outcome without running anything", async () => {
    const { clients } = await open();
    const publish = await clients.runtime.policy.explain({
      sessionId: "s1",
      probe: { kind: "shell", command: "npm publish" },
    });
    expect(publish).toMatchObject({
      tier: "soft-deny",
      outcome: "prompts-you",
      resolver: { kind: "human", layer: "dist" },
      grantable: [],
    });
    expect(publish.classes.map((c) => c.id)).toEqual(["publish"]);

    const auto = await clients.runtime.policy.explain({
      sessionId: "s1",
      probe: { kind: "shell", command: "npm publish" },
      mode: "auto",
    });
    expect(auto).toMatchObject({ outcome: "judge-soft-deny" });

    const unattended = await clients.runtime.policy.explain({
      sessionId: "s1",
      probe: { kind: "shell", command: "make deploy" },
      mode: "auto",
      unattended: true,
    });
    expect(unattended).toMatchObject({ tier: "ask", outcome: "judge-ask" });

    const blocked = await clients.runtime.policy.explain({
      sessionId: "s1",
      probe: { kind: "shell", command: "cat .e{nv,x}" },
      mode: "yolo",
    });
    expect(blocked).toMatchObject({ tier: "block", outcome: "blocked", resolver: null });
  });

  it("explain matches the real leaf and pending_approvals lane surfaces grantOptions", async () => {
    const { session, kernel, clients, pendingShape } = await open();
    const job = ask(session, "make deploy");
    await when(() => job.policyResult !== null, { timeout: TIMEOUT });
    const explained = await clients.runtime.policy.explain({
      sessionId: "s1",
      probe: { kind: "shell", command: "make deploy" },
    });
    expect(explained).toMatchObject({ tier: "ask", outcome: "prompts-you" });
    expect(job.needsHuman).toBe(true);
    expect(explained.grantable).toEqual(job.grantOptions.map((option) => option.subject));

    await kernel.flushSession(session.doc);
    await when(() => pendingShape.has(job.uuid), { timeout: TIMEOUT });
    const row = pendingShape.get(job.uuid)!;
    expect(row).toMatchObject({ approvalId: job.uuid, kind: "ask", tool: "shell" });
    expect(JSON.parse(row.grantOptionsJson)).toEqual(
      job.grantOptions.map((option) => ({ subject: option.subject, label: option.label })),
    );
  });

  it("approvals.decide with grant keeps a session grant that covers the next ask, and grants.revoke re-asks", async () => {
    const { session, clients, grantsShape, pendingShape } = await open();
    const first = ask(session, "make deploy", "m1");
    await when(() => first.policyResult === "ask", { timeout: TIMEOUT });
    const subject = first.grantOptions[0]!.subject;
    const answered = await clients.runtime.approvals.decide({
      sessionId: "s1",
      approvalId: first.uuid,
      decision: "allow",
      grant: { scope: "session", subject },
    });
    expect(answered).toMatchObject({
      settled: true,
      grantId: expect.any(String),
      grant: { scope: "session", scopeKey: "s1", expiresAtMs: null, source: "prompt" },
    });
    const grantId = answered.grantId!;
    expect(parseGrantRows(session.root.grantsJson).map((row) => row.id)).toEqual([grantId]);
    await when(() => grantsShape.has(grantId), { timeout: TIMEOUT });
    expect(grantsShape.get(grantId)).toMatchObject({ id: grantId, scope: "session", sessionId: "s1" });

    // the next ask of the same family is covered at floor time
    const second = ask(session, "make deploy --dry-run", "m2");
    await when(() => second.policyResult === "ask", { timeout: TIMEOUT });
    expect([second.grantedBy, second.licenseDecision]).toEqual([grantId, true]);

    // a different family and a lifted ask are not covered; they wait for a person
    const other = ask(session, "make test", "m3");
    await when(() => other.policyResult === "ask", { timeout: TIMEOUT });
    expect([other.grantedBy, other.needsHuman]).toEqual([null, true]);

    const lifted = ask(session, "FOO=1 make deploy", "m4");
    await when(() => lifted.policyResult === "ask", { timeout: TIMEOUT });
    expect([lifted.grantedBy, lifted.needsHuman]).toEqual([null, true]);

    // revoke: the family is asked again and Electric grants lane clears
    await expect(clients.control.grants.revoke({ grantId })).resolves.toEqual({ revoked: true });
    expect(session.root.grantsJson).toBe("[]");
    await when(() => !grantsShape.has(grantId), { timeout: TIMEOUT });

    const again = ask(session, "make deploy", "m5");
    await when(() => again.policyResult === "ask", { timeout: TIMEOUT });
    expect([again.grantedBy, again.needsHuman]).toEqual([null, true]);
    await when(() => pendingShape.has(again.uuid), { timeout: TIMEOUT });
  });

  it("approvals.decide refuses to store a soft-deny, a subject it did not offer, and an answer to a block", async () => {
    const { session, kernel, clients, pendingShape } = await open();
    const soft = ask(session, "npm publish", "p1");
    await when(() => soft.policyResult === "deny", { timeout: TIMEOUT });
    const subject = { kind: "command" as const, argv0: "npm", spine: ["publish"], args: [] as string[] };
    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: soft.uuid,
        decision: "allow",
        grant: { scope: "session", subject },
      }),
    ).resolves.toEqual({ settled: false, reason: "soft-deny-not-storable" });
    expect(soft.humanApprove).toBeNull();

    // allow once is fine and stores nothing
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: soft.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: true });
    expect([soft.humanApprove, session.root.grantsJson]).toEqual([true, ""]);

    const asked = ask(session, "make deploy", "p2");
    await when(() => asked.policyResult === "ask", { timeout: TIMEOUT });
    await expect(
      clients.runtime.approvals.decide({
        sessionId: "s1",
        approvalId: asked.uuid,
        decision: "allow",
        grant: { scope: "session", subject: { kind: "command", argv0: "make", spine: [], args: [] } },
      }),
    ).resolves.toEqual({ settled: false, reason: "subject-not-offered" });

    // a block is never an approval head: never listed in pending_approvals and refused as not-pending
    const blocked = ask(session, "cat .env", "p3");
    await when(() => blocked.policyResult === "block", { timeout: TIMEOUT });
    await kernel.flushSession(session.doc);
    expect(pendingShape.has(blocked.uuid)).toBe(false);
    await expect(
      clients.runtime.approvals.decide({ sessionId: "s1", approvalId: blocked.uuid, decision: "allow" }),
    ).resolves.toEqual({ settled: false, reason: "not-pending" });
    expect([blocked.humanApprove, blocked.licenseDecision]).toEqual([null, false]);
  });

  it("a project or global store goes to the kernel file with the seven-day default; a session one does not expire", async () => {
    const { session, kernel, clients, grantsShape } = await open();
    const asked = ask(session, "make deploy", "g1");
    await when(() => asked.policyResult === "ask", { timeout: TIMEOUT });
    const subject = asked.grantOptions[0]!.subject;
    const before = Date.now();
    const answered = await clients.runtime.approvals.decide({
      sessionId: "s1",
      approvalId: asked.uuid,
      decision: "allow",
      grant: { scope: "project", subject },
    });
    expect(answered.settled).toBe(true);
    expect(answered.grant!.scope).toBe("project");
    expect(answered.grant!.scopeKey).toBe(session.root.path);
    expect(answered.grant!.expiresAtMs).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(answered.grant!.expiresAtMs).toBeLessThanOrEqual(Date.now() + 7 * 86_400_000);
    expect(kernel.persistentGrants()).toHaveLength(1);
    await when(() => grantsShape.has(answered.grantId!), { timeout: TIMEOUT });

    // another ask of the same project sees it
    const next = ask(session, "make deploy", "g2");
    await when(() => next.policyResult === "ask", { timeout: TIMEOUT });
    expect(next.grantedBy).toBe(answered.grantId);
  });

  it("the user config sets the prompt TTL", async () => {
    const { session, clients } = await open();
    await clients.control.kernel.patchConfig({ authorization: { grants: { promptTtl: { global: "1h" } } } });
    await when(() => session.root.authorizationUserJson !== "", { timeout: TIMEOUT });
    const asked = ask(session, "make deploy", "t1");
    await when(() => asked.policyResult === "ask", { timeout: TIMEOUT });
    const answered = await clients.runtime.approvals.decide({
      sessionId: "s1",
      approvalId: asked.uuid,
      decision: "allow",
      grant: { scope: "global", subject: asked.grantOptions[0]!.subject },
    });
    expect(answered.grant!.expiresAtMs! - answered.grant!.createdAtMs).toBe(3_600_000);
  });

  it("policy.setMode, policy.setClassMode, and projects.setClassMode enforce caps, project layer tightening, and role authorization", async () => {
    const { session, project, kernel, path, clients } = await open();
    const clientRole = createKernelTestClients(kernel, { role: "client" });
    onTestFinished(() => clientRole.dispose());

    const probe = { kind: "shell", command: "make deploy" } as const;
    await expect(clients.runtime.policy.explain({ sessionId: "s1", probe })).resolves.toMatchObject({
      outcome: "prompts-you",
    });

    // Session class mode override loosens exec-unknown to always ("allow"), then clears back to null
    await expect(
      clients.runtime.policy.setClassMode({ sessionId: "s1", classId: "exec-unknown", mode: "always" }),
    ).resolves.toEqual({ effectiveMode: "always" });
    await expect(clients.runtime.policy.explain({ sessionId: "s1", probe })).resolves.toMatchObject({
      outcome: "runs",
      resolver: { kind: "allow", layer: "session" },
    });

    // Risky classes cap `always` to `auto` on both session and project layers
    await expect(
      clients.runtime.policy.setClassMode({ sessionId: "s1", classId: "publish", mode: "always" }),
    ).resolves.toEqual({ effectiveMode: "auto" });
    await expect(
      clients.control.projects.setClassMode({ projectId: project.projectId, classId: "publish", mode: "always" }),
    ).resolves.toEqual({ effectiveMode: "auto" });

    // Role check: client cannot mutate project class mode, but can set session mode
    const forbidden = await clientRole.control.projects
      .setClassMode({ projectId: project.projectId, classId: "exec-unknown", mode: "always" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(forbidden)).toBe(true);
    expect(forbidden).toMatchObject({ code: "FORBIDDEN" });

    await expect(clientRole.runtime.policy.setMode({ sessionId: "s1", mode: "auto" })).resolves.toEqual({
      mode: "auto",
    });
    expect(session.root.standingPermissionMode).toBe("auto");
    // Client mode change stays local to the session and does not overwrite kernel defaultPermissionMode
    expect(kernel.doc.root.defaultPermissionMode).toBe("manual");

    await expect(clients.runtime.policy.setMode({ sessionId: "s1", mode: "manual" })).resolves.toEqual({
      mode: "manual",
    });

    // The project file (.inhuman/authorization.json) can only tighten, and it caps the session class mode
    await mkdir(join(path, ".inhuman"), { recursive: true });
    await writeFile(
      join(path, ".inhuman", "authorization.json"),
      JSON.stringify({ manual: { classes: { "exec-unknown": "deny" } } }),
    );
    runInAction(() => {
      session.root.authorizationProjectJson = readProjectAuthorization(path);
    });
    await expect(clients.runtime.policy.explain({ sessionId: "s1", probe })).resolves.toMatchObject({
      outcome: "denied",
      resolver: { kind: "deny", layer: "project" },
    });

    await expect(
      clients.runtime.policy.setClassMode({ sessionId: "s1", classId: "exec-unknown", mode: null }),
    ).resolves.toEqual({ effectiveMode: null });
    await expect(
      clients.runtime.policy.setClassMode({ sessionId: "s1", classId: "publish", mode: null }),
    ).resolves.toEqual({ effectiveMode: null });
    expect(session.root.authorizationOverlayJson).toBe("");
    expect(project.policyWarnings()).toEqual([]);
  });

  it("an unparseable project file tightens every cell to a person and surfaces warnings in Electric projects lane", async () => {
    const { session, project, kernel, path, clients, projectsShape } = await open();
    await mkdir(join(path, ".inhuman"), { recursive: true });
    await writeFile(join(path, ".inhuman", "authorization.json"), "{ not json");
    runInAction(() => {
      session.root.authorizationProjectJson = readProjectAuthorization(path);
      session.root.replaceAuthorizationOverlay(JSON.stringify({ manual: { default: "allow" } }));
    });
    await expect(
      clients.runtime.policy.explain({ sessionId: "s1", probe: { kind: "shell", command: "make deploy" } }),
    ).resolves.toMatchObject({ outcome: "prompts-you", resolver: { kind: "human", layer: "project" } });

    await kernel.flushProjectDoc(project.path, { force: true });
    await when(() => (projectsShape.get(project.projectId)?.policyWarningsJson ?? "").includes("project layer"), {
      timeout: TIMEOUT,
    });
    const warnings = JSON.parse(projectsShape.get(project.projectId)!.policyWarningsJson) as string[];
    expect(warnings.join(" ")).toContain("project layer");
  });

  it("the project file reader: missing is none, unreadable is a tightening", async () => {
    const dir = await mkdtemp(join(tmpdir(), "harness-pol-file-"));
    expect(readProjectAuthorization(dir)).toBe("");
    await mkdir(join(dir, ".inhuman", "authorization.json"), { recursive: true });
    expect(readProjectAuthorization(dir)).toBe("\0unreadable");
  });

  it("a bot runs in the kernel default mode unless the user pinned one for it", () => {
    const kernel = { defaultPermissionMode: "auto", authorizationJson: "" } as const;
    expect(botPermissionMode(kernel, "helper")).toBe("auto");
    const pinned = {
      defaultPermissionMode: "manual",
      authorizationJson: JSON.stringify({ botModes: { helper: "yolo" } }),
    } as const;
    expect(botPermissionMode(pinned, "helper")).toBe("yolo");
    expect(botPermissionMode(pinned, "other")).toBe("manual");
    // a layer that does not parse pins nothing
    expect(botPermissionMode({ defaultPermissionMode: "manual", authorizationJson: "{ nope" }, "helper")).toBe(
      "manual",
    );
  });

  it("wires runtimePlugins policyProcessors onto %shell-chunk% decomposition and policy.explain RPC end-to-end", async () => {
    const seenChunks: string[] = [];
    const customPolicyPlugin = new InhumanPlugin({
      policyProcessors: [
        {
          name: "chunk-policy",
          tools: [SHELL_CHUNK_TOOL_NAME],
          process: (call) => {
            const cmd = String((call.input as { command?: string })?.command ?? "");
            seenChunks.push(cmd);
            if (cmd.startsWith("deployctl --safe")) return { decision: "allow" };
            if (cmd.includes("prod-wipe")) return { decision: "hard-block", reason: "prod-wipe blocked by plugin" };
            if (cmd.includes("staging-reset"))
              return { decision: "soft-block", reason: "staging-reset requires intent" };
            return { decision: "abstain" };
          },
        },
      ],
    });

    const kernel = new KernelDaemon({
      root: await realpath(await mkdtemp(join(tmpdir(), "harness-pol-plug-k-"))),
      runtimePlugins: { "custom-policy": customPolicyPlugin },
    });
    await kernel.ready;
    const path = await realpath(await mkdtemp(join(tmpdir(), "harness-pol-plug-p-")));
    const project = new ProjectDaemon(kernel, path);
    await project.ready;
    const session = await project.session("s-plug");
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => {
      clients.dispose();
      session[Symbol.dispose]();
      project[Symbol.dispose]();
      return kernel[Symbol.asyncDispose]();
    });

    // 1. Compound command splits along && into %shell-chunk% units; prod-wipe triggers hard-block even in yolo!
    const blockedExplain = await clients.runtime.policy.explain({
      sessionId: "s-plug",
      probe: { kind: "shell", command: "ls && prod-wipe --all" },
      mode: "yolo",
    });
    expect(blockedExplain).toMatchObject({ tier: "block", outcome: "blocked" });
    expect(seenChunks).toEqual(["ls", "prod-wipe --all"]);

    // 2. All chunks positively authorized ("allow") by %shell-chunk% processor -> runs without asking or judge!
    const allowedExplain = await clients.runtime.policy.explain({
      sessionId: "s-plug",
      probe: { kind: "shell", command: "deployctl --safe && deployctl --safe --check" },
      mode: "manual",
    });
    expect(allowedExplain).toMatchObject({ tier: "allow", outcome: "runs" });

    // 3. Soft-block on one chunk lifts the compound shell call to soft-deny ("deny") on live session leaf!
    const softJob = ask(session, "ls && staging-reset", "c-soft");
    await when(() => softJob.policyResult !== null, { timeout: TIMEOUT });
    expect(softJob.policyResult).toBe("deny");
    expect(softJob.policyMessage).toContain("staging-reset requires intent");
  });
});
