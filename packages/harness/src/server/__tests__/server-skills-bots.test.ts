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
  it("persists skills and bots in scm_resources across real evict/rehydrate and isolates tenants without disk writes", async () => {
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

    // 1. Skills (home + project) + live turn expansion via turns.start.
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
    const listedSkills = k1
      .listServerSkills(virtualRepo)
      .map((row) => ({ name: row.name, scope: row.scope, invoke: row.invoke, location: row.location }));
    const skillSourceHasBody =
      k1.readServerSkillSource("server://skill/home/home-audit")?.includes("Audit tenant state safely.") ?? false;
    const skillRows = await db.scan("scm_resources", { where: { kernelId: "tenant-a", kind: "skill" } });

    const session1 = await proj1.session("s-skill-1");
    await session1.patchSettings({ connectionId: scriptedConnectionId(), model: "skill-test-model" });
    attachScriptedModel(k1, session1);
    modelOf(session1).reply({ text: "audited" });
    await clients1.runtime.turns.start({ sessionId: "s-skill-1", prompt: "/home-audit now" });
    const skillTurn = session1.root.head;
    if (!(skillTurn instanceof SessionTurn)) throw new TypeError("expected SessionTurn after turns.start");
    await when(() => skillTurn.reducerExited, { timeout: 5_000 });

    // 2. Bots (home + project) + partial authoring preservation.
    const reviewerCreated = await clients1.control.bots.upsert({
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
    });
    const criticCreated = await clients1.control.bots.upsert({
      name: "critic",
      description: "Criticizes diffs",
      instructions: "Find flaws.",
      recipeScope: "session",
      tools: [],
      skills: [],
      keepAlive: false,
    });
    const plannerCreated = await clients1.control.projects.bots.upsert({
      projectId: "proj-a",
      name: "planner",
      description: "Project planner",
      instructions: "Plan steps.",
      recipeScope: "project",
      tools: [],
      skills: ["compact"],
      keepAlive: true,
      mcp: [{ server: "tracker" }],
    });
    const botsInitial = {
      idsPresent: Boolean(reviewerCreated.botId && criticCreated.botId && plannerCreated.botId),
      reviewerEffort: k1.doc.root.bots.reviewer.reasoningEffort,
      reviewerMcp: JSON.parse(k1.doc.root.bots.reviewer.mcpJson || "[]"),
      plannerDescription: proj1.root.bots.planner.description,
      plannerMcp: JSON.parse(proj1.root.bots.planner.mcpJson || "[]"),
    };

    await clients1.control.bots.upsert({
      name: "reviewer",
      description: "Reviews code v2",
      instructions: "Check invariants closely.",
      recipeScope: "global",
      tools: ["read_file"],
      skills: ["home-audit"],
      keepAlive: false,
    });
    const botsAfterPartialUpdate = {
      description: k1.doc.root.bots.reviewer.description,
      invokes: [...k1.doc.root.bots.reviewer.invokes],
      effort: k1.doc.root.bots.reviewer.reasoningEffort,
    };

    // 3. Park active session, genuinely evict k1, and cold-rehydrate into fresh k2.
    await session1.park();
    lease1[Symbol.dispose]();
    const evictedCount = await registry.evictIdleNow();

    const lease2 = await registry.acquire("tenant-a");
    onTestFinished(() => lease2[Symbol.dispose]());
    const k2 = lease2.kernel;
    const clients2 = createKernelTestClients(k2, { contour: "server" });
    onTestFinished(() => clients2.dispose());
    const proj2 = k2.project(virtualRepo);
    await proj2.ready;
    const rehydrated = {
      evictedCount,
      freshInstance: k2 !== k1,
      skills: k2.listServerSkills(virtualRepo).map((row) => row.name),
      reviewerDescription: k2.doc.root.bots.reviewer.description,
      reviewerInvokes: [...k2.doc.root.bots.reviewer.invokes],
      reviewerEffort: k2.doc.root.bots.reviewer.reasoningEffort,
      plannerDescription: proj2.root.bots.planner.description,
    };

    // 4. Tenant isolation + deletions + zero disk writes.
    const leaseB = await registry.acquire("tenant-b");
    onTestFinished(() => leaseB[Symbol.dispose]());
    const kb = leaseB.kernel;
    const tenantBSees = {
      skills: kb.listServerSkills(null),
      reviewer: kb.doc.root.bots.reviewer,
      critic: kb.doc.root.bots.critic,
    };

    const delProjSkill = await clients2.control.projects.skills.delete({ projectId: "proj-a", name: "compact" });
    const skillsAfterProjDelete = k2.listServerSkills(virtualRepo).map((row) => row.name);
    const delProjBot = await clients2.control.projects.bots.delete({ projectId: "proj-a", name: "planner" });
    const delHomeSkill = await clients2.control.skills.delete({ name: "home-audit" });
    const delHomeBot = await clients2.control.bots.delete({ name: "critic" });

    expect({
      skills: {
        idsPresent: Boolean(homeSkill.skillId && projectSkill.skillId),
        listedSkills,
        skillSourceHasBody,
        dbSkillNames: skillRows.map((row) => row.name).toSorted(),
        sessionSkills: session1.root.skills.map((row) => row.name),
        prompt: skillTurn.prompt,
        derivedMessage: skillTurn.derivedMessage,
      },
      botsInitial,
      botsAfterPartialUpdate,
      rehydrated,
      tenantBSees,
      deletesAndFs: {
        delProjSkill,
        skillsAfterProjDelete,
        delProjBot,
        plannerRemaining: proj2.root.bots.planner,
        delHomeSkill,
        skillsAfterHomeDelete: k2.listServerSkills(virtualRepo),
        delHomeBot,
        criticRemaining: k2.doc.root.bots.critic,
        homeFiles: readdirSync(emptyHome),
        cwdServerDirExists: existsSync(join(process.cwd(), "server:")),
      },
    }).toEqual({
      skills: {
        idsPresent: true,
        listedSkills: [
          {
            name: "compact",
            scope: "project",
            invoke: "skill:compact",
            location: "server://skill/project/proj-a/compact",
          },
          { name: "home-audit", scope: "home", invoke: "home-audit", location: "server://skill/home/home-audit" },
        ],
        skillSourceHasBody: true,
        dbSkillNames: ["compact", "home-audit"],
        sessionSkills: ["compact", "home-audit"],
        prompt: "/home-audit now",
        derivedMessage:
          '<skill name="home-audit" location="server://skill/home/home-audit">\nAudit tenant state safely.\n</skill>\n\nnow',
      },
      botsInitial: {
        idsPresent: true,
        reviewerEffort: "low",
        reviewerMcp: [{ server: "docs", tools: ["search"], account: "tenant" }],
        plannerDescription: "Project planner",
        plannerMcp: [{ server: "tracker" }],
      },
      botsAfterPartialUpdate: { description: "Reviews code v2", invokes: ["critic"], effort: "low" },
      rehydrated: {
        evictedCount: 1,
        freshInstance: true,
        skills: ["compact", "home-audit"],
        reviewerDescription: "Reviews code v2",
        reviewerInvokes: ["critic"],
        reviewerEffort: "low",
        plannerDescription: "Project planner",
      },
      tenantBSees: { skills: [], reviewer: undefined, critic: undefined },
      deletesAndFs: {
        delProjSkill: { deleted: true },
        skillsAfterProjDelete: ["home-audit"],
        delProjBot: { deleted: true },
        plannerRemaining: undefined,
        delHomeSkill: { deleted: true },
        skillsAfterHomeDelete: [],
        delHomeBot: { deleted: true },
        criticRemaining: undefined,
        homeFiles: [],
        cwdServerDirExists: false,
      },
    });
  });
});
