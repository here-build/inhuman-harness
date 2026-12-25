/**
 * Live end-to-end verification of Step 2 RoundPipeline + LaneScheduler invariants
 * through KernelDaemon / ProjectDaemon / SessionDaemon / SessionOrchestrator.
 */
import { readFileSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prompt } from "@inhuman.tools/harness-commons";
import {
  FileMutateToolJob,
  LANE_TAINTED_CODE,
  responseCall,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
  ToolCallJob,
} from "@inhuman.tools/harness-model";
import { when } from "mobx";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { localRuntimePlugins } from "../../../__tests__/helpers/local-plugins.js";
import { attachScriptedModel, modelOf, scriptedConnectionId } from "../../../testkit/scripted-model.js";
import { KernelDaemon } from "../../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../project/ProjectDaemon.js";
import type { SessionDaemon } from "../SessionDaemon.js";

const TIMEOUT = 8_000;

async function openSession(permissionMode: "yolo" | "manual" = "yolo"): Promise<{
  session: SessionDaemon;
  workspace: string;
  kernel: KernelDaemon;
}> {
  const system = await realpath(await mkdtemp(join(tmpdir(), "harness-rp-k-")));
  const workspace = await realpath(await mkdtemp(join(tmpdir(), "harness-rp-p-")));
  const kernel = new KernelDaemon({ root: system, runtimePlugins: localRuntimePlugins() });
  await kernel.ready;
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const session = await project.session("s1");
  attachScriptedModel(kernel, session);
  session.root.permissionMode = permissionMode;
  await session.patchSettings({ connectionId: scriptedConnectionId(), model: "grok-4.6" });
  onTestFinished(async () => {
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
    await Promise.all([
      rm(system, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
    ]);
  });
  return { session, workspace, kernel };
}

type CatalogExec = NonNullable<NonNullable<ReturnType<SessionDaemon["kernel"]["catalog"]["catalogEntry"]>>["execute"]>;

function wrapTool(
  session: SessionDaemon,
  wireName: string,
  fn: (
    orig: CatalogExec,
    args: Parameters<CatalogExec>[0],
    ctx: Parameters<CatalogExec>[1],
  ) => Promise<unknown>,
): void {
  const catalog = session.kernel.catalog;
  const origEntry = catalog.catalogEntry(wireName);
  const origExec = origEntry?.execute;
  if (origEntry == null || origExec == null) throw new Error(`missing ${wireName} catalog entry`);
  catalog.packEntries = catalog.packEntries.map((entry) =>
    entry.wireName === wireName ? { ...entry, execute: (args, ctx) => fn(origExec, args, ctx) } : entry,
  );
}

const wrapWriteFile = (
  session: SessionDaemon,
  fn: Parameters<typeof wrapTool>[2],
) => wrapTool(session, "write_file", fn);

describe("RoundPipeline live runtime invariants", () => {
  it("1. runs disjoint file writes (a.ts, b.ts) in parallel", async () => {
    const { session, workspace } = await openSession("yolo");
    const entered = new Set<string>();
    const bothEntered = Promise.withResolvers<void>();
    wrapWriteFile(session, async (orig, args, ctx) => {
      const rec = args as Record<string, unknown>;
      entered.add(String(rec.path));
      if (entered.size === 2) bothEntered.resolve();
      // Would deadlock if writes serialized instead of running in parallel.
      await bothEntered.promise;
      return orig(args, ctx);
    });
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`write both` });
    session.root.head = turn;
    modelOf(session).reply({
      calls: [
        responseCall("w-a", "write_file", JSON.stringify({ path: "a.ts", content: "A" })),
        responseCall("w-b", "write_file", JSON.stringify({ path: "b.ts", content: "B" })),
      ],
    });
    modelOf(session).reply({ text: "done" });
    await when(() => turn.reducerExited, { timeout: TIMEOUT });
    expect(readFileSync(join(workspace, "a.ts"), "utf8")).toBe("A");
    expect(readFileSync(join(workspace, "b.ts"), "utf8")).toBe("B");
  });

  it("2. serializes write_file(a.ts) -> edit_file(a.ts) and captures fresh post-write priorContent", async () => {
    const { session, workspace } = await openSession("yolo");
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`write then edit` });
    session.root.head = turn;
    modelOf(session).reply({
      calls: [
        responseCall("w-a", "write_file", JSON.stringify({ path: "a.ts", content: "hello world" })),
        responseCall(
          "e-a",
          "edit_file",
          JSON.stringify({ path: "a.ts", old_string: "hello", new_string: "goodbye" }),
        ),
      ],
    });
    modelOf(session).reply({ text: "done" });
    await when(() => turn.reducerExited, { timeout: TIMEOUT });
    const edit = turn.children.find(
      (node): node is FileMutateToolJob => node instanceof FileMutateToolJob && node.toolCallId === "e-a",
    );
    expect(edit?.completed).toBe(true);
    expect(edit?.outcomeSnap?.ok).toBe(true);
    expect(edit?.priorContent).toBe("hello world");
    expect(readFileSync(join(workspace, "a.ts"), "utf8")).toBe("goodbye world");
  });

  it("3. failed or denied mutation taints subsequent mutations on the same lane while reads continue", async () => {
    const { session, workspace } = await openSession("manual");
    await writeFile(join(workspace, "a.ts"), "seed-content");
    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`mutate then read` });
    session.root.head = turn;
    modelOf(session).reply({
      calls: [
        responseCall("w-1", "write_file", JSON.stringify({ path: "a.ts", content: "bad", overwriteExisting: true })),
        responseCall(
          "e-2",
          "edit_file",
          JSON.stringify({ path: "a.ts", old_string: "seed", new_string: "changed" }),
        ),
        responseCall("r-3", "read_file", JSON.stringify({ path: "a.ts" })),
      ],
    });
    await when(() => turn.approvalHead != null, { timeout: TIMEOUT });
    const firstAsk = turn.approvalHead!;
    expect(firstAsk instanceof ToolCallJob && firstAsk.toolCallId).toBe("w-1");
    firstAsk.humanApprove = false;
    modelOf(session).reply({ text: "done" });
    await when(() => turn.reducerExited, { timeout: TIMEOUT });

    const edit = turn.children.find(
      (node): node is FileMutateToolJob => node instanceof FileMutateToolJob && node.toolCallId === "e-2",
    );
    const read = turn.children.find(
      (node): node is SystemToolJob => node instanceof SystemToolJob && node.toolCallId === "r-3",
    );
    expect(edit?.completed).toBe(true);
    expect(edit?.humanApprove).toBeNull();
    expect(edit?.outcomeSnap).toMatchObject({ ok: false, code: LANE_TAINTED_CODE });
    expect(read?.completed).toBe(true);
    expect(read?.outcomeSnap?.ok).toBe(true);
    expect(String(read?.observationPayload())).toContain("seed-content");
    expect(readFileSync(join(workspace, "a.ts"), "utf8")).toBe("seed-content");
  });

  it("4. mutating shell acts as ['local'] root barrier while read-only shell runs concurrently with disjoint write", async () => {
    const { session, workspace } = await openSession("yolo");
    const order: string[] = [];
    const roAndWriteEntered = new Set<string>();
    const bothRoAndWrite = Promise.withResolvers<void>();

    wrapTool(session, "shell", async (orig, args, ctx) => {
      const rec = args as Record<string, unknown>;
      const cmd = String(rec.command ?? "");
      if (cmd.includes("git status")) {
        roAndWriteEntered.add("ro-shell");
        if (roAndWriteEntered.size === 2) bothRoAndWrite.resolve();
        await bothRoAndWrite.promise;
        return orig(args, ctx);
      }
      order.push("mut-shell-start");
      await new Promise((resolve) => setTimeout(resolve, 40));
      const out = await orig(args, ctx);
      order.push("mut-shell-end");
      return out;
    });
    wrapWriteFile(session, async (orig, args, ctx) => {
      const rec = args as Record<string, unknown>;
      const p = String(rec.path);
      if (p === "concurrent.ts") {
        roAndWriteEntered.add("write-concurrent");
        if (roAndWriteEntered.size === 2) bothRoAndWrite.resolve();
        await bothRoAndWrite.promise;
        return orig(args, ctx);
      }
      order.push("write-after-start");
      return orig(args, ctx);
    });

    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`shell barriers` });
    session.root.head = turn;
    modelOf(session).reply({
      calls: [
        responseCall("w-con", "write_file", JSON.stringify({ path: "concurrent.ts", content: "ok" })),
        responseCall("s-ro", "shell", JSON.stringify({ command: "git status" })),
      ],
    });
    modelOf(session).reply({
      calls: [
        responseCall("s-mut", "shell", JSON.stringify({ command: "touch marker.txt" })),
        responseCall("w-after", "write_file", JSON.stringify({ path: "after.ts", content: "after" })),
      ],
    });
    modelOf(session).reply({ text: "done" });
    await when(() => turn.reducerExited, { timeout: TIMEOUT });

    expect(readFileSync(join(workspace, "concurrent.ts"), "utf8")).toBe("ok");
    expect(readFileSync(join(workspace, "after.ts"), "utf8")).toBe("after");
    expect(order).toEqual(["mut-shell-start", "mut-shell-end", "write-after-start"]);
  });

  it("5. does not flush pre-dispatch intent for call i+1 until overlapping call i settles", async () => {
    const { session, kernel } = await openSession("yolo");
    const firstRunning = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    let firstBodySettled = false;
    let secondIntentWhileFirstRunning = false;

    const origFlush = kernel.flushSession.bind(kernel);
    const flushSpy = vi.spyOn(kernel, "flushSession").mockImplementation(async (doc, options) => {
      const edit = doc.root.head?.children.find(
        (node): node is FileMutateToolJob => node instanceof FileMutateToolJob && node.toolCallId === "e-2",
      );
      if (edit?.startedAtMs != null && !firstBodySettled) {
        secondIntentWhileFirstRunning = true;
      }
      return origFlush(doc, options);
    });
    onTestFinished(() => flushSpy.mockRestore());

    wrapWriteFile(session, async (orig, args, ctx) => {
      firstRunning.resolve();
      await releaseFirst.promise;
      const out = await orig(args, ctx);
      firstBodySettled = true;
      return out;
    });

    const turn = new SessionTurn({ turnTail: new SessionSystemPrompt(), prompt: prompt.user`intent ordering` });
    session.root.head = turn;
    modelOf(session).reply({
      calls: [
        responseCall("w-1", "write_file", JSON.stringify({ path: "a.ts", content: "v1" })),
        responseCall("e-2", "edit_file", JSON.stringify({ path: "a.ts", old_string: "v1", new_string: "v2" })),
      ],
    });
    modelOf(session).reply({ text: "done" });
    await firstRunning.promise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(secondIntentWhileFirstRunning).toBe(false);
    releaseFirst.resolve();
    await when(() => turn.reducerExited, { timeout: TIMEOUT });
    expect(secondIntentWhileFirstRunning).toBe(false);
  });
});
