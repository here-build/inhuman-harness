import { prompt } from "@inhuman.tools/harness-commons";
import { SessionDocument, SessionSystemPrompt, SessionTurn, SystemToolJob } from "@inhuman.tools/harness-model";
import { describe, expect, it, onTestFinished } from "vitest";

import { bindSessionCatalog, KernelToolCatalog, type CatalogEntry } from "#harness/tool-catalog/index.js";

import {
  behaviorEntriesThatRun,
  executeSystemTool,
  guardHostTool,
  guardedCallOf,
  stampUnentered,
  ToolCallHandler,
} from "../index.js";

function shellEntry(execute: CatalogEntry["execute"]): CatalogEntry {
  return {
    wireName: "shell",
    description: "shell",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    class: "effect",
    source: { kind: "pack", pluginName: "toolkit" },
    execute,
  };
}

describe("deny/ask do not start the effect", () => {
  it("a license refusal (ask/deny) never reaches catalog.execute", async () => {
    let cores = 0;
    const catalog = new KernelToolCatalog();
    catalog.replacePack([
      shellEntry(async () => {
        cores += 1;
        return { ok: true, text: "ran" };
      }),
    ]);
    const handler = new ToolCallHandler({ catalog });
    const job = handler.admit({
      id: "c2",
      type: "function",
      function: {
        name: "shell",
        arguments: JSON.stringify({ command: "echo hi" }),
      },
    });
    const session = SessionDocument.create("deny-license", "/tmp/deny-license");
    onTestFinished(() => session.destroy());
    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`p`,
      queue: [],
    });
    turn.pushChild(job);
    session.root.head = turn;
    bindSessionCatalog(session.root, catalog);

    const decision = await guardHostTool({
      job: job as SystemToolJob,
      origin: "rpc",
      agent: null,
      behaviorEntries: [],
      guardedCall: (leaf) => guardedCallOf(leaf, session.root.path),
      license: async () => false,
      turnId: turn.uuid,
      onUnentered: stampUnentered,
    });
    if (decision.allowed && job instanceof SystemToolJob) {
      await executeSystemTool(job, new AbortController().signal);
    }

    expect({
      allowed: decision.allowed,
      cores,
      sealed: job.receiptJson,
    }).toEqual({
      allowed: false,
      cores: 0,
      sealed: null,
    });
  });

  it("an RPC origin still asks the license before the effect", async () => {
    let cores = 0;
    const catalog = new KernelToolCatalog();
    catalog.replacePack([
      shellEntry(async () => {
        cores += 1;
        return { ok: true, text: "ran" };
      }),
    ]);
    const job = new ToolCallHandler({ catalog }).admit({
      id: "c3",
      type: "function",
      function: {
        name: "shell",
        arguments: JSON.stringify({ command: "rm -rf x" }),
      },
    });
    const decision = await guardHostTool({
      job: job as SystemToolJob,
      origin: "rpc",
      agent: null,
      behaviorEntries: [],
      guardedCall: (leaf) => guardedCallOf(leaf, "/tmp"),
      license: async () => {
        cores += 10;
        return false;
      },
      turnId: "t",
      onUnentered: stampUnentered,
    });
    expect({ allowed: decision.allowed, cores }).toEqual({
      allowed: false,
      cores: 10,
    });
  });

  it("a behavior-declared name skips the license only while the behavior's entry is the one that runs", async () => {
    const behavior = shellEntry(async () => ({ ok: true, text: "behavior" }));
    const pack = shellEntry(async () => ({ ok: true, text: "pack" }));
    const catalog = new KernelToolCatalog();
    catalog.replacePack([pack]);
    const handler = new ToolCallHandler({ catalog });
    const job = handler.admit({
      id: "c3",
      type: "function",
      function: { name: "shell", arguments: JSON.stringify({ command: "echo hi" }) },
    });
    let licensed = 0;
    const decision = await guardHostTool({
      job: job as SystemToolJob,
      origin: "model",
      agent: null,
      behaviorEntries: behaviorEntriesThatRun([behavior], (wire) => catalog.catalogEntry(wire)),
      guardedCall: (leaf) => guardedCallOf(leaf, "/tmp"),
      license: async () => {
        licensed += 1;
        return false;
      },
      turnId: "t",
      onUnentered: stampUnentered,
    });
    // The pack entry shadows the behavior entry at execution, so the license must still run.
    expect({ allowed: decision.allowed, licensed }).toEqual({ allowed: false, licensed: 1 });
    // Nothing shadows it: the behavior is its own grant.
    const alone = new KernelToolCatalog();
    expect(behaviorEntriesThatRun([behavior], (wire) => alone.catalogEntry(wire))).toEqual([behavior]);
    // The very entry that runs is still skipped.
    expect(behaviorEntriesThatRun([pack], (wire) => catalog.catalogEntry(wire))).toEqual([pack]);
  });

  it("non-hostExempt behavior entries still go through license(); only explicit hostExempt skips", async () => {
    const customBehavior: CatalogEntry = {
      wireName: "custom_plugin_tool",
      description: "custom",
      parameters: { type: "object", properties: {} },
      class: "effect",
      source: { kind: "pack", pluginName: "third-party" },
      execute: async () => ({ ok: true, text: "ran" }),
    };
    const catalog = new KernelToolCatalog();
    catalog.replacePack([customBehavior]);
    const job = new ToolCallHandler({ catalog }).admit({
      id: "c-beh",
      type: "function",
      function: { name: "custom_plugin_tool", arguments: "{}" },
    });

    let licensed = 0;
    const denied = await guardHostTool({
      job: job as SystemToolJob,
      origin: "model",
      agent: null,
      behaviorEntries: [{ wireName: "custom_plugin_tool" }],
      guardedCall: (leaf) => guardedCallOf(leaf, "/tmp"),
      license: async () => {
        licensed += 1;
        return false;
      },
      turnId: "t",
      onUnentered: stampUnentered,
    });
    expect({ allowed: denied.allowed, licensed }).toEqual({ allowed: false, licensed: 1 });

    const exempted = await guardHostTool({
      job: job as SystemToolJob,
      origin: "model",
      agent: null,
      behaviorEntries: [{ wireName: "custom_plugin_tool", hostExempt: true }],
      guardedCall: (leaf) => guardedCallOf(leaf, "/tmp"),
      license: async () => {
        licensed += 100;
        return false;
      },
      turnId: "t",
      onUnentered: stampUnentered,
    });
    expect({ allowed: exempted.allowed, licensed }).toEqual({ allowed: true, licensed: 1 });
  });
});
