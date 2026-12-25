/**
 * Session state a client used to write into its replica goes through HTTP oRPC v2
 * instead, so the daemon stays the one decider.
 */
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import { publishKernelSeat, responseCall, SessionSystemPrompt, SessionTurn } from "@inhuman.tools/harness-model";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { localRuntimePlugins } from "./helpers/local-plugins.js";
import { createKernelTestClients, isRpcContractError, type KernelTestRpcClients } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";
import type { SessionDaemon } from "../daemon/session/SessionDaemon.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../testkit/scripted-model.js";

async function openSession(): Promise<{
  session: SessionDaemon;
  project: ProjectDaemon;
  clients: KernelTestRpcClients;
}> {
  const kernel = new KernelDaemon({
    root: await realpath(await mkdtemp(join(tmpdir(), "harness-door-k-"))),
    runtimePlugins: localRuntimePlugins(),
  });
  await kernel.ready;
  const project = new ProjectDaemon(kernel, await realpath(await mkdtemp(join(tmpdir(), "harness-door-p-"))));
  await project.ready;
  const session = await project.session("s1");
  const clients = createKernelTestClients(kernel);
  onTestFinished(() => {
    clients.dispose();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  return { session, project, clients };
}

describe("client writes through the session door", () => {
  it("control.sessions.setResident flips the resident bit and forbids client role", async () => {
    const { session, clients } = await openSession();
    const on = await clients.control.sessions.setResident({ sessionId: "s1", resident: true });
    const after = session.root.agent.spec.resident;
    await clients.control.sessions.setResident({ sessionId: "s1", resident: false });
    expect({ on, after, off: session.root.agent.spec.resident }).toEqual({
      on: { resident: true },
      after: true,
      off: false,
    });

    const clientRole = createKernelTestClients(session.kernel, { role: "client" });
    onTestFinished(() => clientRole.dispose());
    const err = await clientRole.control.sessions
      .setResident({ sessionId: "s1", resident: true })
      .catch((error: unknown) => error);
    expect(isRpcContractError(err)).toBe(true);
    expect(err).toMatchObject({ code: "FORBIDDEN" });
  });

  it("runtime.approvals.decide answers only the live ask of this session or its worker", async () => {
    const { session, project, clients } = await openSession();
    const other = await project.session("other-session");
    onTestFinished(() => other[Symbol.dispose]());

    attachScriptedModel(session.kernel, session);
    await clients.runtime.sessions.patchSettings({ sessionId: "s1", connectionId: scriptedConnectionId() });
    publishKernelSeat(session.kernel.doc.awareness, "s1");
    session.root.head = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`write` });
    modelOf(session).reply({
      calls: [responseCall("w1", "write_file", JSON.stringify({ path: "README.md", content: "hi" }))],
    });
    await when(() => session.root.findRunningTurn()?.approvalHead != null, { timeout: 5_000 });
    const leaf = session.root.findRunningTurn()!.approvalHead!;
    const answer = { sessionId: "s1", approvalId: leaf.uuid, decision: "deny", comment: "not that file" } as const;

    const unknownSessionErr = await clients.runtime.approvals
      .decide({ ...answer, sessionId: "not-my-worker" })
      .catch((error: unknown) => error);
    expect(isRpcContractError(unknownSessionErr)).toBe(true);
    expect(unknownSessionErr).toMatchObject({ code: "NOT_FOUND" });

    const stranger = await clients.runtime.approvals.decide({ ...answer, sessionId: "other-session" });
    const first = await clients.runtime.approvals.decide(answer);
    const again = await clients.runtime.approvals.decide({ ...answer, decision: "allow" });
    expect({ stranger, first, again, approve: leaf.humanApprove, comment: leaf.approvalComment }).toEqual({
      stranger: { settled: false, reason: "not-pending" },
      first: { settled: true },
      again: { settled: false, reason: "not-pending" },
      approve: false,
      comment: "not that file",
    });
  });
});
