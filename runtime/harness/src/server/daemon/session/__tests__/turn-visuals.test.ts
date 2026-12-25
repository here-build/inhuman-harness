import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionTurn } from "@inhuman.tools/harness-model";
import { mkdtemp, writeJson } from "fs-extra";
import { when } from "mobx";
import sharp from "sharp";
import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients } from "../../../__tests__/rpc-test-helper.js";
import {
  attachScriptedModel,
  installScriptedModel,
  modelOf,
  scriptedConnectionId,
} from "../../../testkit/scripted-model.js";
import { KernelDaemon } from "../../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../project/ProjectDaemon.js";
import type { SessionDaemon } from "../SessionDaemon.js";

async function openSession(): Promise<{ session: SessionDaemon; kernel: KernelDaemon }> {
  const system = await mkdtemp(join(tmpdir(), "harness-visual-k-"));
  const workspace = await mkdtemp(join(tmpdir(), "harness-visual-p-"));
  await writeJson(join(system, "config.json"), { connections: {} });
  const kernel = new KernelDaemon(system);
  await kernel.ready;
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const session = await project.session("s1");
  attachScriptedModel(kernel, session);
  installScriptedModel(kernel, "other");
  onTestFinished(() => {
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
  });
  return { session, kernel };
}

const png1x1 = await sharp({
  create: { width: 1, height: 1, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } },
})
  .png()
  .toBuffer();
const visuals = [{ mime: "image/png", bytesBase64: png1x1.toString("base64") }];

describe("turn.send image capabilities", () => {
  it.each([
    { model: "gpt-6.1-sol", capabilities: { "gpt-6.1-sol": { inputModalities: ["text", "image"] } } },
    { model: "arbitrary", capabilities: { arbitrary: { inputModalities: ["image"] } } },
    { model: "unknown", capabilities: undefined },
    { model: "gpt-4o-mini", capabilities: { "gpt-4o": { supportsVision: false } } },
    { model: "GPT-4o", capabilities: { "gpt-4o": { supportsVision: false } } },
  ])("allows $model using only the selected connection and exact model", async ({ model, capabilities }) => {
    const { session, kernel } = await openSession();
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => clients.dispose());
    await clients.runtime.sessions.patchSettings({
      sessionId: session.sessionId,
      connectionId: scriptedConnectionId(),
      model,
    });
    kernel.connections[scriptedConnectionId()]!.live = { modelCapabilities: capabilities };
    kernel.connections[scriptedConnectionId("other")]!.live = {
      modelCapabilities: { [model]: { inputModalities: ["text"] } },
    };
    modelOf(session).reply({ text: "seen" });
    await expect(
      clients.runtime.turns.start({ sessionId: session.sessionId, prompt: "describe", visuals }),
    ).resolves.toEqual({ turnId: expect.any(String) });
    const turn = session.root.head;
    if (!(turn instanceof SessionTurn)) throw new TypeError("expected a turn");
    await when(() => turn.reducerExited, { timeout: 4_000 });
    expect(turn.visuals.map(({ mime, width, height }) => ({ mime, width, height }))).toEqual([
      { mime: "image/png", width: 1, height: 1 },
    ]);
    const visualId = turn.visuals[0]!.id;
    const asset = await clients.fetchAsset(`/assets/sessions/${session.sessionId}/visuals/${visualId}`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/png");
    expect((await asset.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it.each([
    { model: "arbitrary", capabilities: { arbitrary: { inputModalities: ["text"] } } },
    { model: "gpt-4o", capabilities: { "gpt-4o": { supportsVision: false } } },
    { model: " gpt-4o ", capabilities: { "gpt-4o": { supportsVision: false } } },
    {
      model: "arbitrary",
      connection: ` ${scriptedConnectionId()} `,
      capabilities: { arbitrary: { inputModalities: ["text"] } },
    },
    { model: "", capabilities: undefined },
  ])("rejects explicit text-only or empty model: $model", async (row) => {
    const { model, capabilities } = row;
    const { session, kernel } = await openSession();
    await session.patchSettings({
      connectionId: "connection" in row ? row.connection : scriptedConnectionId(),
      model,
    });
    kernel.connections[scriptedConnectionId()]!.live = { modelCapabilities: capabilities };
    kernel.connections[scriptedConnectionId("other")]!.live = {
      modelCapabilities: { [model]: { inputModalities: ["text", "image"] } },
    };
    await expect(session.startTurn({ prompt: "describe", visuals })).rejects.toThrow("this model can't see images");
  });

  it("requires a connection before checking model metadata", async () => {
    const { session } = await openSession();
    await session.patchSettings({ connectionId: "", model: "" });
    await expect(session.startTurn({ prompt: "describe", visuals })).rejects.toThrow("connection is required");
  });
});
