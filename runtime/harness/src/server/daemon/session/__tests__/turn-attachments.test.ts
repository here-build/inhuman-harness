import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CompletionJob, SessionTurn, type UserAttachmentIdentity } from "@inhuman.tools/harness-model";
import { writeJson } from "fs-extra";
import { when } from "mobx";
import { describe, expect, it, onTestFinished } from "vitest";

import { viewWire } from "../../../../providers/openai-compat/actor.js";
import { createKernelTestClients } from "../../../__tests__/rpc-test-helper.js";
import {
  attachScriptedModel,
  modelOf,
  scriptedConnectionId,
} from "../../../testkit/scripted-model.js";
import { KernelDaemon, type KernelDaemonOptions } from "../../kernel/KernelDaemon.js";
import { ProjectDaemon } from "../../project/ProjectDaemon.js";
import type { SessionAttachmentHostPort } from "../attachment-host.js";
import type { SessionDaemon } from "../SessionDaemon.js";

async function openHarness(options: KernelDaemonOptions = {}): Promise<{
  kernel: KernelDaemon;
  project: ProjectDaemon;
  session: SessionDaemon;
  otherSession: SessionDaemon;
}> {
  const system = mkdtempSync(join(tmpdir(), "harness-att-k-"));
  const workspace = mkdtempSync(join(tmpdir(), "harness-att-p-"));
  await writeJson(join(system, "config.json"), { connections: {} });
  const kernel = new KernelDaemon({ root: system, ...options });
  await kernel.ready;
  const project = new ProjectDaemon(kernel, workspace);
  await project.ready;
  const session = await project.session("s1");
  const otherSession = await project.session("s2");
  attachScriptedModel(kernel, session);
  attachScriptedModel(kernel, otherSession);
  await session.patchSettings({ connectionId: scriptedConnectionId(), model: "gpt-4o" });
  await otherSession.patchSettings({ connectionId: scriptedConnectionId(), model: "gpt-4o" });
  onTestFinished(() => {
    otherSession[Symbol.dispose]();
    session[Symbol.dispose]();
    project[Symbol.dispose]();
    kernel[Symbol.dispose]();
    rmSync(system, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });
  return { kernel, project, session, otherSession };
}

describe("turn file attachments", () => {
  it("uploads, starts an attachment-only turn, projects into viewWire, serves HTTP assets, and preserves across rewind", async () => {
    const fakePreviewBytes = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
    const { kernel, session } = await openHarness({
      enrichAttachment: async ({ name }) =>
        name.endsWith(".pdf")
          ? {
              summary: "2 pages",
              meta: { pageCount: 2 },
              preview: {
                bytes: fakePreviewBytes,
                mime: "image/webp",
                width: 240,
                height: 320,
              },
            }
          : null,
    });
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => clients.dispose());

    const txtFile = new File(["hello attachment world\nsecond line"], "Заметки тест.txt", { type: "text/plain" });
    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", "utf8");
    const pdfFile = new File([pdfBytes], "contract.pdf", { type: "application/pdf" });

    const uploadedTxt = await clients.runtime.attachments.upload({
      sessionId: session.sessionId,
      file: txtFile,
    });
    const uploadedPdf = await clients.runtime.attachments.upload({
      sessionId: session.sessionId,
      file: pdfFile,
    });

    expect(uploadedTxt.kind).toBe("text");
    expect(uploadedTxt.meta?.inlined).toBe(true);
    expect(uploadedTxt.meta?.previewText).toBe("hello attachment world\nsecond line");
    expect(uploadedPdf.kind).toBe("pdf");
    expect(uploadedPdf.summary).toBe("2 pages");
    expect(uploadedPdf.meta?.preview?.mime).toBe("image/webp");
    expect(uploadedPdf.meta?.preview?.width).toBe(240);
    expect(uploadedPdf.meta?.preview?.height).toBe(320);
    expect(uploadedPdf.meta?.preview?.blobId).toMatch(/^[0-9a-f]{64}$/);
    expect(session.root.stagedAttachments[uploadedTxt.id]).toBeDefined();

    // Preview blob is served via /assets/sessions/:sessionId/blobs/:blobId
    const previewRes = await clients.fetchAsset(
      `/assets/sessions/${session.sessionId}/blobs/${uploadedPdf.meta!.preview!.blobId}`,
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("etag")).toBe(`"sha256-${uploadedPdf.meta!.preview!.blobId}"`);
    expect(new Uint8Array(await previewRes.arrayBuffer())).toEqual(fakePreviewBytes);

    // Start turn with empty prompt + both attachments
    modelOf(session).reply({ text: "first reply" });
    const started = await clients.runtime.turns.start({
      sessionId: session.sessionId,
      prompt: "",
      attachments: [{ id: uploadedTxt.id }, { id: uploadedPdf.id }],
    });
    expect(started.turnId).toBeTruthy();

    const turn1 = session.root.head;
    if (!(turn1 instanceof SessionTurn)) throw new TypeError("expected SessionTurn");
    await when(() => turn1.reducerExited, { timeout: 4_000 });

    expect(turn1.prompt).toBe("");
    expect(turn1.attachments.map((a) => a.id)).toEqual([uploadedTxt.id, uploadedPdf.id]);
    expect(session.root.stagedAttachments[uploadedTxt.id]).toBeUndefined();
    expect(session.root.stagedAttachments[uploadedPdf.id]).toBeUndefined();

    // Verify viewWire output inside kernel context
    const completion = turn1.doneWork.find((c): c is CompletionJob => c instanceof CompletionJob)?.expectation;
    expect(completion).toBeDefined();
    const wire = kernel.runInStoreContext(() => [...viewWire(completion!)], session.sessionId);
    const userMsg = wire.find((m) => m.role === "user");
    expect(typeof userMsg?.content).toBe("string");
    expect(userMsg?.content).toContain('<attachment id="');
    expect(userMsg?.content).toContain("hello attachment world");
    expect(userMsg?.content).toContain(`id=${uploadedPdf.id}`);
    expect(userMsg?.content).toContain("2 pages");
    expect(userMsg?.content).not.toContain("%PDF-1.4");

    // HTTP GET & HEAD /assets/sessions/:sessionId/attachments/:id
    const assetPath = `/assets/sessions/${session.sessionId}/attachments/${uploadedTxt.id}`;
    const getRes = await clients.fetchAsset(assetPath);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-disposition")).toContain("attachment;");
    expect(getRes.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(await getRes.text()).toBe("hello attachment world\nsecond line");

    const etag = getRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const headRes = await clients.fetchAsset(assetPath, { method: "HEAD" });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
    const notModRes = await clients.fetchAsset(assetPath, { headers: { "if-none-match": etag! } });
    expect(notModRes.status).toBe(304);

    // Cross-session isolation
    const crossRes = await clients.fetchAsset(`/assets/sessions/s2/attachments/${uploadedTxt.id}`);
    expect(crossRes.status).toBe(404);

    // Start a second turn, then rewind back to turn1 and reuse existing attachment ID without re-upload
    modelOf(session).reply({ text: "second reply" });
    await clients.runtime.turns.start({
      sessionId: session.sessionId,
      prompt: "second turn",
    });
    const turn2 = session.root.head as SessionTurn;
    await when(() => turn2.reducerExited, { timeout: 4_000 });

    await clients.runtime.turns.rewind({ sessionId: session.sessionId, turnId: turn1.uuid });
    modelOf(session).reply({ text: "resent reply" });
    const resent = await clients.runtime.turns.start({
      sessionId: session.sessionId,
      prompt: "follow up after rewind",
      attachments: [{ id: uploadedPdf.id }],
    });
    expect(resent.turnId).toBeTruthy();
    const turn3 = session.root.head as SessionTurn;
    await when(() => turn3.reducerExited, { timeout: 4_000 });
    expect(turn3.attachments.map((a) => a.id)).toEqual([uploadedPdf.id]);
  });

  it("rejects forged attachment refs, HTML/SVG/dangerous extensions, and spoofed PDFs", async () => {
    const { kernel, session } = await openHarness();
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => clients.dispose());

    await expect(
      clients.runtime.turns.start({
        sessionId: session.sessionId,
        prompt: "hi",
        attachments: [{ id: "forged-id" }],
      }),
    ).rejects.toThrow(/unknown attachment/);

    const htmlFile = new File(["<!doctype html><script>alert(1)</script>"], "page.txt", { type: "text/plain" });
    await expect(
      clients.runtime.attachments.upload({ sessionId: session.sessionId, file: htmlFile }),
    ).rejects.toThrow(/HTML\/SVG/);

    const exeFile = new File(["MZ"], "evil.exe", { type: "application/octet-stream" });
    await expect(
      clients.runtime.attachments.upload({ sessionId: session.sessionId, file: exeFile }),
    ).rejects.toThrow(/not allowed/);

    const spoofedPdf = new File(["just plain text"], "fake.pdf", { type: "application/pdf" });
    await expect(
      clients.runtime.attachments.upload({ sessionId: session.sessionId, file: spoofedPdf }),
    ).rejects.toThrow(/PDF/);
  });

  it("resolves and serves attachments from an external SessionAttachmentHostPort", async () => {
    const externalBytes = Buffer.from("external host content", "utf8");
    const externalAttachment: UserAttachmentIdentity = {
      id: "ext-att-1",
      name: "hosted.txt",
      mime: "text/plain",
      size: externalBytes.byteLength,
      kind: "text",
      summary: "from host",
      meta: { encoding: "utf-8", inlined: true },
    };
    const hostPort: SessionAttachmentHostPort = {
      async resolveAttachment(sessionId, id) {
        return sessionId === "s1" && id === externalAttachment.id ? externalAttachment : null;
      },
      async readAttachmentBytes(sessionId, id) {
        return sessionId === "s1" && id === externalAttachment.id
          ? { bytes: externalBytes, mime: "text/plain", name: "hosted.txt" }
          : null;
      },
      readAttachmentBytesSync(sessionId, id) {
        return sessionId === "s1" && id === externalAttachment.id ? externalBytes : null;
      },
    };

    const { kernel, session } = await openHarness({ attachmentHost: hostPort });
    const clients = createKernelTestClients(kernel);
    onTestFinished(() => clients.dispose());

    modelOf(session).reply({ text: "external ok" });
    await clients.runtime.turns.start({
      sessionId: session.sessionId,
      prompt: "read hosted",
      attachments: [{ id: externalAttachment.id }],
    });
    const turn = session.root.head as SessionTurn;
    await when(() => turn.reducerExited, { timeout: 4_000 });
    expect(turn.attachments).toEqual([externalAttachment]);

    const res = await clients.fetchAsset(`/assets/sessions/s1/attachments/${externalAttachment.id}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("external host content");
    expect((await clients.fetchAsset(`/assets/sessions/s2/attachments/${externalAttachment.id}`)).status).toBe(404);
  });
});
