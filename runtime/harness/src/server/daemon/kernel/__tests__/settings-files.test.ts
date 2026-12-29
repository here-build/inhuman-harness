import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseSkillMarkdown } from "@inhuman.tools/project-instructions/skills";
import { isRpcContractError } from "@inhuman.tools/rpc";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients } from "../../../__tests__/rpc-test-helper.js";
import { parseConfigJson } from "../../../schemas/well-known.js";
import { defaultBotsHome, overlayBotDir, projectBotsDir } from "../../bots/index.js";
import { ProjectDaemon } from "../../project/ProjectDaemon.js";
import { KernelDaemon } from "../KernelDaemon.js";
import { applyConfigSet, applyPluginSet } from "../settings-config.js";
import {
  assertLocalFsRoot,
  listSkillFiles,
  readBotAuthoring,
  removeBotFile,
  removeSkillFile,
  writeBotFile,
  writeSkillFile,
} from "../settings-files.js";

describe("settings files", () => {
  it("writes a skill under the root and lists it as a project skill", () => {
    const root = mkdtempSync(join(tmpdir(), "harness-skill-"));
    const location = writeSkillFile(root, "review", "Look again", "Read the diff.");
    const source = readFileSync(location, "utf8");
    expect(source).toContain("name: review");
    expect(parseSkillMarkdown(source, "review")?.body.trim()).toBe("Read the diff.");
    expect(listSkillFiles(root, null).map((row) => row.name)).toEqual(["review"]);
    removeSkillFile(root, "review");
    expect(listSkillFiles(root, null)).toEqual([]);
  });

  it("qualifies reserved command collisions and retains invoke in the list contract", () => {
    const root = mkdtempSync(join(tmpdir(), "harness-skill-"));
    writeSkillFile(root, "undo", "Skill undo", "Undo a change.");
    const location = join(root, ".agents", "skills", "undo", "SKILL.md");
    const skills = listSkillFiles(root, null, new Set(["undo"]));
    expect(skills).toEqual([
      { name: "undo", description: "Skill undo", location, invoke: "skill:undo", scope: "project" },
    ]);
  });

  it("retains canonical invokes for duplicate names across project and home", () => {
    const root = mkdtempSync(join(tmpdir(), "harness-skill-"));
    const home = mkdtempSync(join(tmpdir(), "harness-skill-home-"));
    writeSkillFile(root, "review", "Project review", "Read the diff.");
    writeSkillFile(home, "review", "Home review", "Read the whole project.");
    const projectLocation = join(root, ".agents", "skills", "review", "SKILL.md");
    const homeLocation = join(home, ".agents", "skills", "review", "SKILL.md");
    const listed = listSkillFiles(root, home);
    expect(listed.map(({ name, invoke, scope }) => ({ name, invoke, scope }))).toEqual([
      { name: "review", invoke: "review", scope: "project" },
      { name: "review", invoke: "agents:review", scope: "home" },
    ]);
    const skills = listSkillFiles(root, home, new Set(["review"]));
    expect(skills).toEqual([
      {
        name: "review",
        description: "Project review",
        location: projectLocation,
        invoke: "skill:review",
        scope: "project",
      },
      {
        name: "review",
        description: "Home review",
        location: homeLocation,
        invoke: "agents:review",
        scope: "home",
      },
    ]);
  });

  it("refuses a skill name that leaves the root", () => {
    const root = mkdtempSync(join(tmpdir(), "harness-skill-"));
    expect(() => writeSkillFile(root, "../escape", "", "")).toThrow(/invalid skill name/);
  });

  it("writes a bot markdown file", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-bot-"));
    const file = writeBotFile(dir, {
      name: "scribe",
      description: "Writes notes",
      instructions: "Be brief.",
      recipeScope: "session",
      tools: ["read_file"],
      skills: [],
      keepAlive: false,
    });
    expect(readFileSync(file, "utf8")).toContain("Be brief.");
    expect(file.endsWith("scribe.md")).toBe(true);
    writeBotFile(dir, {
      name: "scribe",
      description: "Writes notes",
      instructions: "Be brief.",
      recipeScope: "global",
      tools: ["read_file"],
      skills: [],
      keepAlive: false,
      mcp: [{ server: "notes", tools: ["search"], account: "desk" }],
    });
    expect(readBotAuthoring(dir, "scribe")?.mcp).toEqual([{ server: "notes", tools: ["search"], account: "desk" }]);
  });

  it("patches plugin policy and daemon fields without dropping the other", () => {
    const config = parseConfigJson({
      plugins: { tasks: { enabled: true, guards: ["abc"] } },
      compact: "@inhuman.tools/harness/compact.scm",
    });
    applyPluginSet(config, { name: "tasks", enabled: false });
    expect(config.plugins.tasks).toEqual({ enabled: false, guards: ["abc"] });
    applyConfigSet(config, { approvalAskThrottleMs: 0, textOnlyContinue: false, superKey: "cmd" });
    expect(config.approvalAskThrottleMs).toBe(0);
    expect(config.superKey).toBe("cmd");
    expect(config.reActLoopIntentDetectedTrigger).toMatchObject({ enabled: false });
    expect(config.compact).toBe("@inhuman.tools/harness/compact.scm");
  });
});

it("skill upsert, listSkillFiles, and session sync agree on the qualified invocation when a host command owns the bare name", async () => {
  const root = mkdtempSync(join(tmpdir(), "harness-skill-rpc-k-"));
  const workspace = mkdtempSync(join(tmpdir(), "harness-skill-rpc-p-"));
  await using kernel = new KernelDaemon(root);
  await kernel.ready;
  using project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const clients = createKernelTestClients(kernel);
  onTestFinished(() => clients.dispose());
  using session = await project.session("s-skill");

  const upserted = await clients.control.projects.skills.upsert({
    projectId: project.path,
    name: "compact",
    description: "Local compact skill",
    body: "Summarize the work.",
  });
  const listed = listSkillFiles(project.path, null, new Set(Object.keys(kernel.doc.root.commands))).find(
    (skill) => skill.name === "compact",
  );
  const sessionSkill = session.root.skills.find((skill) => skill.name === "compact");
  const scmRow = await kernel.db.get("scm_resources", upserted.skillId);
  expect({
    list: listed?.invoke,
    session: sessionSkill?.invoke,
    body: listed ? parseSkillMarkdown(readFileSync(listed.location, "utf8"), "compact")?.body.trim() : null,
    scmBody: scmRow ? parseSkillMarkdown(scmRow.source, "compact")?.body.trim() : null,
  }).toEqual({
    list: "skill:compact",
    session: "skill:compact",
    body: "Summarize the work.",
    scmBody: "Summarize the work.",
  });

  await expect(
    clients.control.projects.skills.upsert({
      projectId: project.path,
      name: "../escape",
      description: "bad",
      body: "bad",
    }),
  ).rejects.toSatisfy((error: unknown) => isRpcContractError(error));
});

it("refuses URI schemes and relative paths across local FS skill and bot helpers (#02)", () => {
  const prevHome = process.env.INHUMAN_HOME;
  const isolatedHome = mkdtempSync(join(tmpdir(), "harness-home-guard-"));
  onTestFinished(() => {
    if (prevHome === undefined) delete process.env.INHUMAN_HOME;
    else process.env.INHUMAN_HOME = prevHome;
    rmSync(isolatedHome, { recursive: true, force: true });
  });
  process.env.INHUMAN_HOME = isolatedHome;

  for (const badPath of ["server://kernel/t1", "server://project/p1", "relative/dir", ""]) {
    expect(() => assertLocalFsRoot(badPath, "test")).toThrow(/expected an absolute local path/);
    expect(() => writeSkillFile(badPath, "review", "desc", "body")).toThrow(/expected an absolute local path/);
    expect(() => removeSkillFile(badPath, "review")).toThrow(/expected an absolute local path/);
    expect(() => listSkillFiles(badPath, null)).toThrow(/expected an absolute local path/);
    expect(() =>
      writeBotFile(badPath, {
        name: "scribe",
        description: "Writes notes",
        instructions: "Brief.",
        recipeScope: "project",
        tools: [],
        skills: [],
        keepAlive: false,
      }),
    ).toThrow(/expected an absolute local path/);
    expect(() => removeBotFile(badPath, "scribe")).toThrow(/expected an absolute local path/);
    expect(() => readBotAuthoring(badPath, "scribe")).toThrow(/expected an absolute local path/);
    expect(() => projectBotsDir(badPath)).toThrow(/expected an absolute local path/);
    expect(() => overlayBotDir(badPath, [])).toThrow(/expected an absolute local path/);
  }
  expect(() => defaultBotsHome("server://kernel/t1")).toThrow(/expected a local kernel root/);
});
