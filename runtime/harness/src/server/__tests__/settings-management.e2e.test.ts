/**
 * Settings writes go through the kernel HTTP oRPC v2 doors, then the assertion reads
 * the live documents and Electric/SQLite state that the kernel runs on.
 */
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseSkillMarkdown } from "@inhuman.tools/project-instructions/skills";
import { when } from "mobx";
import { describe, expect, it } from "vitest";

import { createKernelTestClients, createTestExtraRpcPlanes } from "./rpc-test-helper.js";
import { defaultBotsHome } from "../daemon/bots/paths.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { listSkillFiles, writeBotFile } from "../daemon/kernel/settings-files.js";
import { ProjectDaemon } from "../daemon/project/ProjectDaemon.js";

const TASKS = fileURLToPath(new URL("../../../../../plugins/inhuman-plugin-tasks", import.meta.url));
const FACE_TIMEOUT = 4_000;

describe("settings management", () => {
  it("writes skills, bots, plugins, and an mcp server onto the live documents", async () => {
    const system = await mkdtemp(join(tmpdir(), "harness-settings-k-"));
    const workspace = await mkdtemp(join(tmpdir(), "harness-settings-p-"));
    const home = await mkdtemp(join(tmpdir(), "harness-settings-h-"));
    const kernel = new KernelDaemon(system);
    const clients = createKernelTestClients(kernel, {
      contour: "local",
      remote: false,
      extraRpcPlanes: createTestExtraRpcPlanes(),
    });
    let opened = false;
    try {
      await kernel.ready;
      opened = true;
      const project = new ProjectDaemon(kernel, workspace);
      await project.ready;
      const previousHome = process.env.INHUMAN_HOME;
      try {
        process.env.INHUMAN_HOME = home;
        const projectSkill = await clients.control.projects.skills.upsert({
          projectId: project.projectId,
          name: "review-e2e",
          description: "Look again",
          body: "Read the diff.",
        });
        const homeSkill = await clients.control.skills.upsert({
          name: "home-glance",
          description: "From home",
          body: "Stay here.",
        });
        const listed = listSkillFiles(project.path, home);
        const reviewSkill = listed.find((skill) => skill.name === "review-e2e" && skill.scope === "project");
        if (reviewSkill === undefined) throw new Error("missing review-e2e skill");
        const body = parseSkillMarkdown(readFileSync(reviewSkill.location, "utf8"), "review-e2e")?.body.trim() ?? "";
        const first = await project.session("s1");
        const admitted = first.root.skills.map((skill) => skill.name);

        const removedProjectSkill = await clients.control.projects.skills.delete({
          projectId: project.projectId,
          name: "review-e2e",
        });
        const removedHomeSkill = await clients.control.skills.delete({ name: "home-glance" });
        const again = listSkillFiles(project.path, home);
        const second = await project.session("s2");

        expect({
          projectSkill: projectSkill.skillId !== "",
          homeSkill: homeSkill.skillId !== "",
          reviewMeta: { name: reviewSkill.name, scope: reviewSkill.scope, description: reviewSkill.description },
          listed: listed.map((skill) => skill.name),
          body,
          admitted,
          removedProjectSkill,
          removedHomeSkill,
          afterRemove: again.map((skill) => skill.name),
          mintedAgain: second.root.skills.map((skill) => skill.name),
        }).toEqual({
          projectSkill: true,
          homeSkill: true,
          reviewMeta: { name: "review-e2e", scope: "project", description: "Look again" },
          listed: expect.arrayContaining(["review-e2e", "home-glance"]),
          body: "Read the diff.",
          admitted: expect.arrayContaining(["review-e2e", "home-glance"]),
          removedProjectSkill: { deleted: true },
          removedHomeSkill: { deleted: true },
          afterRemove: expect.not.arrayContaining(["review-e2e", "home-glance"]),
          mintedAgain: expect.not.arrayContaining(["review-e2e", "home-glance"]),
        });
      } finally {
        if (previousHome === undefined) delete process.env.INHUMAN_HOME;
        else process.env.INHUMAN_HOME = previousHome;
      }

      writeBotFile(defaultBotsHome(kernel.root), {
        name: "keeper",
        description: "Holds a behavior",
        instructions: "Keep it.",
        recipeScope: "session",
        tools: [],
        skills: [],
        keepAlive: false,
        behavior: { program: "./keep.scm" },
      });
      await when(() => kernel.doc.root.bots.keeper?.behaviorJson != null, { timeout: FACE_TIMEOUT });
      await clients.control.bots.upsert({
        name: "keeper",
        description: "Keeps",
        instructions: "Keep it.",
        recipeScope: "session",
        tools: [],
        skills: [],
        keepAlive: false,
      });
      await when(() => kernel.doc.root.bots.keeper?.description === "Keeps", { timeout: FACE_TIMEOUT });

      await clients.control.bots.upsert({
        name: "scribe",
        description: "Writes notes",
        instructions: "Be brief.",
        recipeScope: "session",
        tools: ["read_file"],
        skills: [],
        keepAlive: false,
      });
      await when(() => kernel.doc.root.bots.scribe != null, { timeout: FACE_TIMEOUT });
      await clients.control.bots.upsert({
        name: "glance",
        description: "Looks again",
        instructions: "Look.",
        recipeScope: "session",
        tools: [],
        skills: ["review-e2e"],
        keepAlive: false,
        invokes: ["scribe"],
        reasoningEffort: "low",
        modelPreferences: ["gpt-test"],
        mcp: [{ server: "notes", tools: ["search"], account: "desk" }],
      });
      await when(() => kernel.doc.root.bots.glance?.reasoningEffort === "low", { timeout: FACE_TIMEOUT });
      await clients.control.bots.upsert({
        name: "glance",
        description: "Edits notes",
        instructions: "Look.",
        recipeScope: "session",
        tools: [],
        skills: ["review-e2e"],
        keepAlive: false,
      });
      await when(() => kernel.doc.root.bots.glance?.description === "Edits notes", { timeout: FACE_TIMEOUT });
      const glance = kernel.doc.root.bots.glance;
      const kept: unknown = JSON.parse(kernel.doc.root.bots.keeper?.behaviorJson ?? "null");
      const glanceMcp: unknown = JSON.parse(glance?.mcpJson || "[]");
      const glanceFace = {
        description: glance?.description,
        invokes: glance == null ? [] : [...glance.invokes],
        reasoningEffort: glance?.reasoningEffort,
        modelPreferences: glance == null ? [] : [...glance.modelPreferences],
        skills: glance == null ? [] : [...glance.skills],
        mcp: glanceMcp,
      };

      await clients.control.projects.bots.upsert({
        projectId: project.projectId,
        name: "note",
        description: "Project note",
        instructions: "Local.",
        recipeScope: "project",
        tools: [],
        skills: [],
        keepAlive: true,
        mcp: [{ server: "notes" }],
      });
      await when(() => (project.root.bots.note?.mcpJson ?? "") !== "", { timeout: FACE_TIMEOUT });
      const noteMcp: unknown = JSON.parse(project.root.bots.note?.mcpJson || "[]");
      await expect(
        clients.control.projects.bots.delete({ projectId: project.projectId, name: "note" }),
      ).resolves.toEqual({ deleted: true });
      await when(() => project.root.bots.note == null, { timeout: FACE_TIMEOUT });
      await expect(clients.control.bots.delete({ name: "glance" })).resolves.toEqual({ deleted: true });
      await when(() => kernel.doc.root.bots.glance == null, { timeout: FACE_TIMEOUT });

      const adopted = await clients.driveFlow(
        await clients.control.connections.create({
          source: { kind: "mcp" },
          name: "notes",
          settings: { command: "echo", args: ["hi"] },
        }),
        () => ({ kind: "dismiss" }),
      );
      if (adopted.status !== "done") throw new Error("mcp adopt did not connect");
      await expect(
        clients.control.connections.patch({
          connectionId: adopted.result.connectionId,
          name: "notes-local",
          settings: { command: "printf" },
        }),
      ).resolves.toEqual({ ok: true });
      const connection = kernel.doc.root.connections[adopted.result.connectionId];
      const connectionFace = {
        driver: connection?.driver.name,
        name: connection?.name,
        command: connection?.configuration.command,
        args: connection?.configuration.args,
      };

      const seededPlugins = Object.keys(kernel.doc.root.plugins).sort();
      const seededCommands = ["goal", "plan", "plugins"].filter((verb) => kernel.doc.root.commands[verb] != null);
      const installed = await clients.local.plugins.install({ spec: pathToFileURL(TASKS).href });
      await expect(
        clients.control.plugins.patch({ plugin: "tasks", enabled: false, foreground: false }),
      ).resolves.toEqual({ ok: true });
      const disabled = {
        enabled: kernel.doc.root.plugins.tasks?.enabled,
        foreground: kernel.doc.root.plugins.tasks?.foreground,
      };
      await expect(clients.local.plugins.remove({ plugin: "tasks" })).resolves.toEqual({ removed: true });
      const removed = kernel.doc.root.plugins.tasks == null;
      const reinstalled = await clients.local.plugins.install({ spec: "@inhuman.tools/plugin-tasks" });

      expect({
        keeper: kept,
        glance: glanceFace,
        note: noteMcp,
        noteGone: project.root.bots.note == null,
        glanceGone: kernel.doc.root.bots.glance == null,
        connection: connectionFace,
        seededPlugins,
        seededCommands,
        installed,
        disabled,
        removed,
        reinstalled,
        restoredEnabled: kernel.doc.root.plugins.tasks?.enabled,
      }).toEqual({
        keeper: { program: "./keep.scm" },
        glance: {
          description: "Edits notes",
          invokes: ["scribe"],
          reasoningEffort: "low",
          modelPreferences: ["gpt-test"],
          skills: ["review-e2e"],
          mcp: [{ server: "notes", tools: ["search"], account: "desk" }],
        },
        note: [{ server: "notes" }],
        noteGone: true,
        glanceGone: true,
        connection: {
          driver: "mcp-stdio",
          name: "notes-local",
          command: "printf",
          args: ["hi"],
        },
        seededPlugins: ["fusion", "goal", "offload-tingle", "tasks"],
        seededCommands: ["goal", "plan", "plugins"],
        installed: { plugin: "tasks", npmName: "@inhuman.tools/plugin-tasks" },
        disabled: { enabled: false, foreground: false },
        removed: true,
        reinstalled: { plugin: "tasks", npmName: "@inhuman.tools/plugin-tasks" },
        restoredEnabled: true,
      });
    } finally {
      clients.dispose();
      if (opened) kernel[Symbol.dispose]();
    }
  }, 120_000);
});
