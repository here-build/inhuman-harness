import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionTurn } from "@inhuman.tools/harness-model";
import { SqliteKvStore } from "@inhuman.tools/scope-plane-sqlite";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients } from "./rpc-test-helper.js";
import { MultiKernelRegistry } from "../multi-kernel-registry.js";
import { MemorySecretsVault } from "../secrets.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../testkit/scripted-model.js";

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Server contour DB-backed skills and bots (#02)", () => {
  it("persists skills and bots in scm_resources across evict/rehydrate and isolates tenants without disk writes", async () => {
    const dir = tempDir("server-scm-skills-bots-");
    const emptyHome = tempDir("server-scm-empty-home-");
    const db = new SqliteKvStore(join(dir, "harness.db"));
    onTestFinished(() => db.close());

    const prevHome = process.env.INHUMAN_HOME;
    process.env.INHUMAN_HOME = emptyHome;
    onTestFinished(() => {
      if (prevHome === undefined) delete process.env.INHUMAN_HOME;
      else process.env.INHUMAN_HOME = prevHome;
    });

    const registry = new MultiKernelRegistry({
      db,
      idleEvictMs: 0,
      createSecretsVault: () => new MemorySecretsVault(),
    });
    onTestFinished(() => registry[Symbol.asyncDispose]());

    const virtualRepo = "/virtual/tenant-a/repo";
    const lease1 = await registry.acquire("tenant-a");
    const k1 = lease1.kernel;
    const clients1 = createKernelTestClients(k1, { contour: "server" });
    onTestFinished(() => clients1.dispose());

    await clients1.control.projects.create({
      projectId: "proj-a",
      workspacePath: virtualRepo,
      kind: "virtual",
      title: "Tenant A Repo",
    });
    const proj1 = k1.project(virtualRepo);
    await proj1.ready;

    // 1. Skills (home + project)
    const homeSkill = await clients1.control.skills.upsert({
      name: "home-audit",
      description: "Tenant home audit",
      body: "Audit tenant state safely.",
    });
    const projectSkill = await clients1.control.projects.skills.upsert({
      projectId: "proj-a",
      name: "compact",
      description: "Project compact helper",
      body: "Summarize carefully.",
    });
    expect(homeSkill.skillId).toBeTruthy();
    expect(projectSkill.skillId).toBeTruthy();

    const listed = k1.listServerSkills(virtualRepo);
    expect(
      listed.map((row) => ({ name: row.name, scope: row.scope, invoke: row.invoke, location: row.location })),
    ).toEqual([
      {
        name: "compact",
        scope: "project",
        invoke: "skill:compact",
        location: "server://skill/project/proj-a/compact",
      },
      {
        name: "home-audit",
        scope: "home",
        invoke: "home-audit",
        location: "server://skill/home/home-audit",
      },
    ]);
    expect(k1.readServerSkillSource("server://skill/home/home-audit")).toContain("Audit tenant state safely.");

    const skillRows = await db.scan("scm_resources", { where: { kernelId: "tenant-a", kind: "skill" } });
    expect(skillRows.map((row) => row.name).toSorted()).toEqual(["compact", "home-audit"]);

    const session1 = await proj1.session("s-skill-1");
    await session1.patchSettings({ connectionId: scriptedConnectionId(), model: "skill-test-model" });
    attachScriptedModel(k1, session1);
    modelOf(session1).reply({ text: "audited" });
    await clients1.runtime.turns.start({
      sessionId: "s-skill-1",
      prompt: "/home-audit now",
    });
    const skillTurn = session1.root.head;
    if (!(skillTurn instanceof SessionTurn)) throw new TypeError("expected SessionTurn after turns.start");
    await when(() => skillTurn.reducerExited, { timeout: 5_000 });
    expect({
      sessionSkills: session1.root.skills.map((row) => row.name),
      prompt: skillTurn.prompt,
      derivedMessage: skillTurn.derivedMessage,
    }).toEqual({
      sessionSkills: ["compact", "home-audit"],
      prompt: "/home-audit now",
      derivedMessage:
        '<skill name="home-audit" location="server://skill/home/home-audit">\nAudit tenant state safely.\n</skill>\n\nnow',
    });

    // 2. Bots (home + project) + partial authoring preservation
    await expect(
      clients1.control.bots.upsert({
        name: "reviewer",
        description: "Reviews code",
        instructions: "Check invariants.",
        recipeScope: "global",
        tools: ["read_file"],
        skills: ["home-audit"],
        keepAlive: false,
        invokes: ["critic"],
        reasoningEffort: "low",
        modelPreferences: ["gpt-test"],
        mcp: [{ server: "docs", tools: ["search"], account: "tenant" }],
      }),
    ).resolves.toEqual({ botId: expect.any(String) });
    await expect(
      clients1.control.bots.upsert({
        name: "critic",
        description: "Criticizes diffs",
        instructions: "Find flaws.",
        recipeScope: "session",
        tools: [],
        skills: [],
        keepAlive: false,
      }),
    ).resolves.toEqual({ botId: expect.any(String) });
    await expect(
      clients1.control.projects.bots.upsert({
        projectId: "proj-a",
        name: "planner",
        description: "Project planner",
        instructions: "Plan steps.",
        recipeScope: "project",
        tools: [],
        skills: ["compact"],
        keepAlive: true,
        mcp: [{ server: "tracker" }],
      }),
    ).resolves.toEqual({ botId: expect.any(String) });

    expect(k1.doc.root.bots.reviewer?.reasoningEffort).toBe("low");
    expect(JSON.parse(k1.doc.root.bots.reviewer?.mcpJson || "[]")).toEqual([
      { server: "docs", tools: ["search"], account: "tenant" },
    ]);
    expect(proj1.root.bots.planner?.description).toBe("Project planner");
    expect(JSON.parse(proj1.root.bots.planner?.mcpJson || "[]")).toEqual([{ server: "tracker" }]);

    // Update home bot omitting optional authoring fields -> previous metadata stays intact.
    await expect(
      clients1.control.bots.upsert({
        name: "reviewer",
        description: "Reviews code v2",
        instructions: "Check invariants closely.",
        recipeScope: "global",
        tools: ["read_file"],
        skills: ["home-audit"],
        keepAlive: false,
      }),
    ).resolves.toEqual({ botId: expect.any(String) });
    expect(k1.doc.root.bots.reviewer?.description).toBe("Reviews code v2");
    expect([...(k1.doc.root.bots.reviewer?.invokes ?? [])]).toEqual(["critic"]);
    expect(k1.doc.root.bots.reviewer?.reasoningEffort).toBe("low");

    // Park active session so idle eviction actually disposes k1 and forces cold rehydration from SqliteKvStore.
    await session1.park();
    lease1[Symbol.dispose]();
    await expect(registry.evictIdleNow()).resolves.toBe(1);

    const lease2 = await registry.acquire("tenant-a");
    onTestFinished(() => lease2[Symbol.dispose]());
    const k2 = lease2.kernel;
    expect(k2).not.toBe(k1);
    const clients2 = createKernelTestClients(k2, { contour: "server" });
    onTestFinished(() => clients2.dispose());
    const proj2 = k2.project(virtualRepo);
    await proj2.ready;

    expect({
      rehydratedSkills: k2.listServerSkills(virtualRepo).map((row) => row.name),
      reviewerDescription: k2.doc.root.bots.reviewer?.description,
      reviewerInvokes: [...(k2.doc.root.bots.reviewer?.invokes ?? [])],
      reviewerEffort: k2.doc.root.bots.reviewer?.reasoningEffort,
      plannerDescription: proj2.root.bots.planner?.description,
    }).toEqual({
      rehydratedSkills: ["compact", "home-audit"],
      reviewerDescription: "Reviews code v2",
      reviewerInvokes: ["critic"],
      reviewerEffort: "low",
      plannerDescription: "Project planner",
    });

    // 3. Tenant isolation: tenant-b does not see tenant-a's skills or bots.
    const leaseB = await registry.acquire("tenant-b");
    onTestFinished(() => leaseB[Symbol.dispose]());
    const kb = leaseB.kernel;
    expect(kb.listServerSkills(null)).toEqual([]);
    expect(kb.doc.root.bots.reviewer).toBeUndefined();
    expect(kb.doc.root.bots.critic).toBeUndefined();

    // 4. Remove persists and updates live docs.
    await expect(clients2.control.projects.skills.delete({ projectId: "proj-a", name: "compact" })).resolves.toEqual({
      deleted: true,
    });
    expect(k2.listServerSkills(virtualRepo).map((row) => row.name)).toEqual(["home-audit"]);
    await expect(clients2.control.projects.bots.delete({ projectId: "proj-a", name: "planner" })).resolves.toEqual({
      deleted: true,
    });
    expect(proj2.root.bots.planner).toBeUndefined();

    await expect(clients2.control.skills.delete({ name: "home-audit" })).resolves.toEqual({ deleted: true });
    expect(k2.listServerSkills(virtualRepo)).toEqual([]);
    await expect(clients2.control.bots.delete({ name: "critic" })).resolves.toEqual({ deleted: true });
    expect(k2.doc.root.bots.critic).toBeUndefined();

    // 5. No files leaked into INHUMAN_HOME or CWD `server:`.
    expect(readdirSync(emptyHome)).toEqual([]);
    expect(existsSync(join(process.cwd(), "server:"))).toBe(false);
  });
});
