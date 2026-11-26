import { tmpdir } from "node:os";
import { join } from "node:path";

import { projectScopeId } from "@inhuman.tools/harness-contract";
import { KernelDocument, KernelRoot, SessionDocument, SessionRoot } from "@inhuman.tools/harness-model";
import { DocumentContainer } from "@inhuman.tools/model";
import { mkdtemp, readJson } from "fs-extra";
import { autorun } from "mobx";
import { describe, expect, it } from "vitest";

import { createKernelTestClients, type KernelTestRpcClients } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";

const SEEDED = { theme: "project", editor: "vim", connection: "grok", goal: "ship" };

describe("session kv", () => {
  it("last-choice bag: kv and permissionMode seed, attach, clear, scope, replica", async () => {
    using hosts = await fixture();
    const { kernel, project, clients } = hosts;

    const snapshots: Array<Record<string, string>> = [];
    const stopWatch = autorun(() => {
      snapshots.push({
        theme: kernel.doc.root.kvs.theme ?? "<absent>",
        editor: kernel.doc.root.kvs.editor ?? "<absent>",
        connection: kernel.doc.root.kvs.connection ?? "<absent>",
        scratch: kernel.doc.root.kvs.scratch ?? "<absent>",
      });
    });
    kernel.doc.root.applyKvs([
      { form: "kv-set", key: "theme", value: "kernel" },
      { form: "kv-set", key: "editor", value: "vim" },
      { form: "kv-set", key: "connection", value: "grok" },
      { form: "kv-set", key: "scratch", value: "x" },
      { form: "kv-clear", key: "scratch" },
    ]);
    stopWatch();
    expect(snapshots).toEqual([
      { theme: "<absent>", editor: "<absent>", connection: "<absent>", scratch: "<absent>" },
      { theme: "kernel", editor: "vim", connection: "grok", scratch: "<absent>" },
    ]);

    project.root.applyKvs([
      { form: "kv-set", key: "theme", value: "project" },
      { form: "kv-set", key: "goal", value: "ship" },
    ]);

    const session = await project.session("s1");
    expect({
      session: session.root.kvs,
      kernelTheme: kernel.doc.root.kvs.theme,
      projectEditor: project.root.kvs.editor,
    }).toEqual({
      session: SEEDED,
      kernelTheme: "kernel",
      projectEditor: undefined,
    });

    using sessionReplica = liveSessionReplica(session.doc);
    using kernelReplica = liveKernelReplica(kernel.doc);
    expect(sessionReplica.root.kvs).toEqual(SEEDED);

    kernel.doc.root.applyKvs([{ form: "kv-set", key: "later", value: "nope" }]);
    const attached = await project.session("s1");
    expect({ same: attached === session, kvs: attached.root.kvs }).toEqual({ same: true, kvs: SEEDED });

    const next = await project.session("s2");
    expect({
      s2: next.root.kvs,
      s1Later: session.root.kvs.later,
    }).toEqual({
      s2: { ...SEEDED, later: "nope" },
      s1Later: undefined,
    });

    await expect(clients.runtime.sessions.patchSettings({ sessionId: "s1", model: "m1" })).resolves.toEqual({
      ok: true,
    });
    expect({
      session: session.root.kvs.model,
      project: project.root.kvs.model,
      kernel: kernel.doc.root.kvs.model,
      replica: sessionReplica.root.kvs.model,
      used: kernel.doc.root.modelsUsage["grok/m1"],
      file: await readJson(join(kernel.root, "kv.json")),
      s3: (await project.session("s3")).root.kvs.model,
    }).toEqual({
      session: "m1",
      project: "m1",
      kernel: "m1",
      replica: "m1",
      used: expect.any(Number),
      file: expect.objectContaining({ model: "m1" }),
      s3: "m1",
    });

    await clients.runtime.sessions.patchSettings({ sessionId: "s1", reasoningEffort: "low" });
    await clients.runtime.sessions.patchSettings({ sessionId: "s1", reasoningEffort: null });
    expect({
      session: session.root.kvs.reasoningEffort,
      project: project.root.kvs.reasoningEffort,
      kernel: kernel.doc.root.kvs.reasoningEffort,
      file: await readJson(join(kernel.root, "kv.json")),
      s4: (await project.session("s4")).root.kvs.reasoningEffort,
    }).toEqual({
      session: undefined,
      project: "low",
      kernel: "low",
      file: expect.objectContaining({ reasoningEffort: "low" }),
      s4: "low",
    });

    await clients.control.projects.patch({ projectId: projectScopeId(project.path), defaultContext: "other" });
    expect({
      project: project.root.kvs.context,
      session: session.root.kvs.context,
      kernel: kernel.doc.root.kvs.context,
    }).toEqual({ project: "other", session: undefined, kernel: undefined });

    await clients.control.kernel.patchConfig({ defaultContext: "mono" });
    expect({
      kernel: kernel.doc.root.kvs.context,
      replica: kernelReplica.root.kvs.context,
      session: session.root.kvs.context,
      project: project.root.kvs.context,
      file: await readJson(join(kernel.root, "kv.json")),
    }).toEqual({
      kernel: "mono",
      replica: "mono",
      session: undefined,
      project: "other",
      file: expect.objectContaining({ context: "mono" }),
    });

    await clients.control.kernel.patchConfig({ defaultContext: null });
    expect({
      kernel: kernel.doc.root.kvs.context,
      replica: kernelReplica.root.kvs.context,
      file: await readJson(join(kernel.root, "kv.json")),
    }).toEqual({
      kernel: undefined,
      replica: undefined,
      file: { model: "m1", reasoningEffort: "low" },
    });

    expect({
      session: session.root.permissionMode,
      project: project.root.defaultPermissionMode,
      kernel: kernel.doc.root.defaultPermissionMode,
    }).toEqual({ session: "manual", project: "", kernel: "manual" });

    session.root.permissionMode = "yolo";
    expect({
      session: session.root.permissionMode,
      project: project.root.defaultPermissionMode,
      kernel: kernel.doc.root.defaultPermissionMode,
      config: await configPolicy(kernel.root),
    }).toEqual({ session: "yolo", project: "", kernel: "manual", config: undefined });

    await expect(clients.runtime.policy.setMode({ sessionId: "s1", mode: "auto" })).resolves.toEqual({ mode: "auto" });
    expect({
      session: session.root.permissionMode,
      standing: session.root.standingPermissionMode,
      project: project.root.defaultPermissionMode,
      kernel: kernel.doc.root.defaultPermissionMode,
      config: await configPolicy(kernel.root),
    }).toEqual({ session: "auto", standing: "auto", project: "auto", kernel: "auto", config: "auto" });

    const policyAttached = await project.session("s1");
    kernel.adjustConfig((config) => {
      config.defaultPermissionMode = "yolo";
    });
    const afterAuto = await project.session("s-auto");
    expect({
      same: policyAttached === session,
      current: policyAttached.root.permissionMode,
      project: project.root.defaultPermissionMode,
      minted: afterAuto.root.permissionMode,
    }).toEqual({ same: true, current: "auto", project: "auto", minted: "auto" });

    using other = await secondProject(kernel);
    const fresh = await other.session("p2-s1");
    expect({
      session: fresh.root.permissionMode,
      project: other.root.defaultPermissionMode,
      kernel: kernel.doc.root.defaultPermissionMode,
    }).toEqual({ session: "yolo", project: "", kernel: "yolo" });

    await expect(clients.runtime.policy.setMode({ sessionId: fresh.sessionId, mode: "manual" })).resolves.toEqual({
      mode: "manual",
    });
    expect({
      other: other.root.defaultPermissionMode,
      original: project.root.defaultPermissionMode,
      kernel: kernel.doc.root.defaultPermissionMode,
      config: await configPolicy(kernel.root),
      s3: (await project.session("s5")).root.permissionMode,
      p2: (await other.session("p2-s2")).root.permissionMode,
    }).toEqual({
      other: "manual",
      original: "auto",
      kernel: "manual",
      config: "manual",
      s3: "auto",
      p2: "manual",
    });
  });

  it("lastUsedConnectionModel: mint merges kernel+project; operator writes through, client role stays session-local", async () => {
    using hosts = await fixture();
    const { kernel, project, clients, clientRoleClients } = hosts;

    kernel.doc.root.stampModelUsage("work", "gpt-4");
    const seeded = await project.session("lucm-s1");
    expect(seeded.root.lastUsedConnectionModel).toEqual({ work: "gpt-4" });

    // Project wins on collision; kernel-only keys survive.
    project.root.stampLastUsedConnectionModel("work", "gpt-4o");
    project.root.stampLastUsedConnectionModel("personal", "claude");
    const merged = await project.session("lucm-s2");
    expect(merged.root.lastUsedConnectionModel).toEqual({ work: "gpt-4o", personal: "claude" });

    // Client-role session writes stay on the session without writing through.
    await clientRoleClients.runtime.sessions.patchSettings({
      sessionId: "lucm-s2",
      connectionId: "work",
      model: "gpt-5",
      reasoningEffort: "medium",
    });
    expect({
      sessionModel: merged.root.kvs.model,
      sessionEffort: merged.root.kvs.reasoningEffort,
      sessionLast: merged.root.lastUsedConnectionModel.work,
      projectModel: project.root.kvs.model,
      projectEffort: project.root.kvs.reasoningEffort,
      projectLast: project.root.lastUsedConnectionModel.work,
      kernelModel: kernel.doc.root.kvs.model,
      kernelEffort: kernel.doc.root.kvs.reasoningEffort,
      kernelLast: kernel.doc.root.lastUsedConnectionModel.work,
      used: kernel.doc.root.modelsUsage["work/gpt-5"],
    }).toEqual({
      sessionModel: "gpt-5",
      sessionEffort: "medium",
      sessionLast: "gpt-4o",
      projectModel: undefined,
      projectEffort: undefined,
      projectLast: "gpt-4o",
      kernelModel: undefined,
      kernelEffort: undefined,
      kernelLast: "gpt-4",
      used: undefined,
    });

    // Operator writes remember across session + project + kernel.
    await clients.runtime.sessions.patchSettings({
      sessionId: "lucm-s2",
      connectionId: "work",
      model: "gpt-5",
      reasoningEffort: "high",
    });
    expect({
      session: merged.root.lastUsedConnectionModel.work,
      project: project.root.lastUsedConnectionModel.work,
      kernel: kernel.doc.root.lastUsedConnectionModel.work,
      sessionEffort: merged.root.kvs.reasoningEffort,
      projectEffort: project.root.kvs.reasoningEffort,
      kernelEffort: kernel.doc.root.kvs.reasoningEffort,
    }).toEqual({
      session: "gpt-5",
      project: "gpt-5",
      kernel: "gpt-5",
      sessionEffort: "high",
      projectEffort: "high",
      kernelEffort: "high",
    });

    // Later sessions mint the remembered state.
    const mintedLater = await project.session("lucm-s3");
    expect(mintedLater.root.lastUsedConnectionModel).toEqual({
      work: "gpt-5",
      personal: "claude",
    });
    expect(mintedLater.root.kvs.reasoningEffort).toBe("high");
  });
});

type Hosts = {
  kernel: KernelDaemon;
  project: ProjectDaemon;
  clients: KernelTestRpcClients;
  clientRoleClients: KernelTestRpcClients;
  [Symbol.dispose](): void;
};

async function fixture(): Promise<Hosts> {
  const system = await mkdtemp(join(tmpdir(), "harness-skv-k-"));
  const workspace = await mkdtemp(join(tmpdir(), "harness-skv-p-"));
  const kernel = new KernelDaemon(system);
  await kernel.ready;
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const clients = createKernelTestClients(kernel);
  const clientRoleClients = createKernelTestClients(kernel, { role: "client" });
  return {
    kernel,
    project,
    clients,
    clientRoleClients,
    [Symbol.dispose](): void {
      clientRoleClients.dispose();
      clients.dispose();
      project[Symbol.dispose]();
      kernel[Symbol.dispose]();
    },
  };
}

async function secondProject(kernel: KernelDaemon): Promise<ProjectDaemon> {
  const workspace = await mkdtemp(join(tmpdir(), "harness-skv-p2-"));
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  return project;
}

async function configPolicy(root: string): Promise<unknown> {
  return ((await readJson(join(root, "config.json"))) as { defaultPermissionMode?: unknown }).defaultPermissionMode;
}

function liveSessionReplica(owner: SessionDocument): { root: SessionDocument["root"]; [Symbol.dispose](): void } {
  const root = new SessionRoot({ sessionId: owner.root.sessionId, path: owner.root.path });
  const replica = new DocumentContainer(root);
  replica.applyNodeRows({ rootId: owner.root.uuid, upserts: owner.toNodeRows(), reset: true });
  const stop = owner.onPatch(() => {
    replica.applyNodeRows({ rootId: owner.root.uuid, upserts: owner.toNodeRows(), reset: true });
  });
  return {
    get root() {
      return replica.root;
    },
    [Symbol.dispose](): void {
      stop();
      replica.destroy();
    },
  };
}

function liveKernelReplica(owner: KernelDocument): { root: KernelDocument["root"]; [Symbol.dispose](): void } {
  const root = new KernelRoot();
  const replica = new DocumentContainer(root);
  replica.applyNodeRows({ rootId: owner.root.uuid, upserts: owner.toNodeRows(), reset: true });
  const stop = owner.onPatch(() => {
    replica.applyNodeRows({ rootId: owner.root.uuid, upserts: owner.toNodeRows(), reset: true });
  });
  return {
    get root() {
      return replica.root;
    },
    [Symbol.dispose](): void {
      stop();
      replica.destroy();
    },
  };
}
