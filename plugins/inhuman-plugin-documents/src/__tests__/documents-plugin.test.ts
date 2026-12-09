import { prompt } from "@inhuman.tools/harness-commons";
import {
  SessionDocument,
  SessionSystemPrompt,
  SessionTurn,
  userAttachmentsJson,
  type UserAttachmentIdentity,
} from "@inhuman.tools/harness-model";
import { liftToolImages } from "@inhuman.tools/turn/context";
import ExcelJS from "exceljs";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";

import {
  createDocumentAttachmentEnricher,
  createDocumentsPlugin,
  createSessionRootFilesPort,
  type SessionFilesPort,
} from "../index.js";

async function buildSamplePdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([600, 800]);
  p1.drawText("Alpha contract clause", { x: 50, y: 720, size: 18, font });
  p1.drawText("Payment due within 30 days.", { x: 50, y: 680, size: 14, font });
  // Page 2 has no extractable text -> classified as scan_needed
  doc.addPage([600, 800]);
  return new Uint8Array(await doc.save());
}

async function buildSampleXlsx(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("Summary");
  ws.addRow(["Company", "Amount"]);
  ws.addRow(["Acme Corp", 1250]);
  const buf = await wb.xlsx.writeBuffer();
  return new Uint8Array(buf);
}

describe("@inhuman.tools/plugin-documents", () => {
  it("enriches PDF, XLSX, and CSV uploads and runs list/read/inspect/cite tools", async () => {
    const pdfBytes = await buildSamplePdf();
    const xlsxBytes = await buildSampleXlsx();
    const csvBytes = new TextEncoder().encode("id,title\n1,Widget\n2,Gadget\n");
    const txtBytes = new TextEncoder().encode("0123456789".repeat(40));

    const enrich = createDocumentAttachmentEnricher();
    const pdfMeta = await enrich({
      sessionId: "s1",
      name: "contract.pdf",
      mime: "application/pdf",
      bytes: pdfBytes,
    });
    expect(pdfMeta?.kind).toBe("pdf");
    expect(pdfMeta?.meta?.pageCount).toBe(2);
    expect(pdfMeta?.meta?.scanNeededPages).toEqual([2]);
    expect(pdfMeta?.summary).toContain("2 pages");
    expect(pdfMeta?.preview?.mime).toBe("image/webp");
    expect(pdfMeta?.preview?.width).toBeGreaterThan(0);
    expect(pdfMeta?.preview?.height).toBeGreaterThan(0);
    expect(pdfMeta?.preview?.bytes.byteLength).toBeGreaterThan(0);

    const xlsxMeta = await enrich({
      sessionId: "s1",
      name: "numbers.xlsx",
      mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: xlsxBytes,
    });
    expect(xlsxMeta?.kind).toBe("xlsx");
    expect(xlsxMeta?.meta?.sheets).toEqual(["Summary"]);
    expect(xlsxMeta?.preview).toBeUndefined();

    const csvMeta = await enrich({
      sessionId: "s1",
      name: "items.csv",
      mime: "text/csv",
      bytes: csvBytes,
    });
    expect(csvMeta?.kind).toBe("csv");
    expect(csvMeta?.meta?.encoding).toBeTruthy();

    const filesMap = new Map<string, { file: UserAttachmentIdentity; bytes: Uint8Array }>([
      [
        "f-pdf",
        {
          file: {
            id: "f-pdf",
            name: "contract.pdf",
            mime: "application/pdf",
            size: pdfBytes.byteLength,
            kind: "pdf",
            sha256: "a".repeat(64),
            summary: pdfMeta?.summary,
            meta: pdfMeta?.meta,
          },
          bytes: pdfBytes,
        },
      ],
      [
        "f-xlsx",
        {
          file: {
            id: "f-xlsx",
            name: "numbers.xlsx",
            mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size: xlsxBytes.byteLength,
            kind: "xlsx",
            sha256: "b".repeat(64),
            meta: xlsxMeta?.meta,
          },
          bytes: xlsxBytes,
        },
      ],
      [
        "f-txt",
        {
          file: {
            id: "f-txt",
            name: "long.txt",
            mime: "text/plain",
            size: txtBytes.byteLength,
            kind: "text",
            sha256: "c".repeat(64),
          },
          bytes: txtBytes,
        },
      ],
    ]);

    const port: SessionFilesPort = {
      async listFiles(sessionId) {
        return sessionId === "s1" ? [...filesMap.values()].map((e) => e.file) : [];
      },
      async readFileBytes(sessionId, fileId) {
        return sessionId === "s1" ? (filesMap.get(fileId) ?? null) : null;
      },
    };

    const ocrSpy = vi.fn(async ({ page }: { page: number }) => `OCR text from page ${page}`);
    const pluginWithOcr = createDocumentsPlugin({
      files: port,
      ocr: { recognizePage: ocrSpy },
    });
    const pluginNoOcr = createDocumentsPlugin({ files: port });

    const listTool = pluginWithOcr.tools.find((t) => t.name === "list_chat_files")!;
    const readTool = pluginWithOcr.tools.find((t) => t.name === "read_chat_file")!;
    const readToolNoOcr = pluginNoOcr.tools.find((t) => t.name === "read_chat_file")!;
    const inspectTool = pluginWithOcr.tools.find((t) => t.name === "inspect_chat_file_page")!;
    const citeTool = pluginWithOcr.tools.find((t) => t.name === "cite_chat_file")!;

    // 1. Authenticated callCtx.sessionId overrides model-supplied sessionId
    const listed = (await listTool.execute({ sessionId: "evil-other-session" }, { sessionId: "s1" })) as {
      files: UserAttachmentIdentity[];
    };
    expect(listed.files.map((f) => f.id)).toEqual(["f-pdf", "f-xlsx", "f-txt"]);

    // 2. read_chat_file page 1 + page 2 (OCR vs hint)
    const p1Res = (await readTool.execute({ fileId: "f-pdf", pageStart: 1, pageEnd: 1 }, { sessionId: "s1" })) as {
      digest: { fullText: string };
    };
    expect(p1Res.digest.fullText).toContain("Alpha contract clause");

    const p2OcrRes = (await readTool.execute({ fileId: "f-pdf", pageStart: 2, pageEnd: 2 }, { sessionId: "s1" })) as {
      digest: { fullText: string };
      ocrApplied?: boolean;
    };
    expect(ocrSpy).toHaveBeenCalledTimes(1);
    expect(p2OcrRes.ocrApplied).toBe(true);
    expect(p2OcrRes.digest.fullText).toContain("OCR text from page 2");

    const p2HintRes = (await readToolNoOcr.execute(
      { fileId: "f-pdf", pageStart: 2, pageEnd: 2 },
      { sessionId: "s1" },
    )) as { ocrHint?: string };
    expect(p2HintRes.ocrHint).toContain("inspect_chat_file_page");

    // 3. Char pagination with offset & maxChars
    const txtWin1 = (await readTool.execute({ fileId: "f-txt", offset: 0, maxChars: 200 }, { sessionId: "s1" })) as {
      digest: { fullText: string };
      hasMore: boolean;
      nextOffset?: number;
      totalChars: number;
    };
    expect(txtWin1.totalChars).toBe(400);
    expect(txtWin1.digest.fullText.length).toBe(200);
    expect(txtWin1.hasMore).toBe(true);
    expect(txtWin1.nextOffset).toBe(200);

    // 4. inspect_chat_file_page returns native MCP image block accepted by liftToolImages
    const inspected = await inspectTool.execute({ fileId: "f-pdf", page: 1, dpi: 120 }, { sessionId: "s1" });
    const lifted = liftToolImages(inspected);
    expect(lifted.images).toHaveLength(1);
    expect(lifted.images[0]?.mime).toBe("image/webp");
    expect(lifted.images[0]?.bytes?.byteLength).toBeGreaterThan(0);

    // 5. cite_chat_file on PDF (returns regions + WebP crop) and XLSX
    const pdfCite = await citeTool.execute(
      { fileId: "f-pdf", quote: "Alpha contract clause" },
      { sessionId: "s1" },
    );
    const liftedCite = liftToolImages(pdfCite);
    expect(liftedCite.images).toHaveLength(1);
    expect(liftedCite.images[0]?.mime).toBe("image/webp");
    const citeBlocks = liftedCite.payload as ReadonlyArray<{ readonly type: string; readonly text?: string }>;
    const parsedPdfCite = JSON.parse(citeBlocks[0]?.text ?? "{}") as {
      verified: boolean;
      evidence?: { kind?: string; regions?: unknown[] };
    };
    expect(parsedPdfCite.verified).toBe(true);
    expect(parsedPdfCite.evidence?.kind).toBe("file-pdf");
    expect(parsedPdfCite.evidence?.regions?.length).toBeGreaterThan(0);

    const xlsxCite = (await citeTool.execute(
      { fileId: "f-xlsx", quote: "Acme Corp" },
      { sessionId: "s1" },
    )) as { verified: boolean; evidence: { sheet: string } };
    expect(xlsxCite.verified).toBe(true);
    expect(xlsxCite.evidence.sheet).toBe("Summary");
  });

  it("createSessionRootFilesPort resolves attachments across parentSessionId for subagents", async () => {
    const parentDoc = SessionDocument.create("parent-s", "/tmp");
    const att: UserAttachmentIdentity = {
      id: "att-parent-1",
      name: "spec.txt",
      mime: "text/plain",
      size: 5,
      kind: "text",
      sha256: "d".repeat(64),
    };
    const parentTurn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`parent`,
      attachmentsJson: userAttachmentsJson([att]),
      queue: [],
    });
    parentDoc.root.seatHead(parentTurn);

    const childDoc = SessionDocument.create("child-s", "/tmp");
    childDoc.root.agent.spec.parentSessionId = "parent-s";

    const port = createSessionRootFilesPort({
      resolveRoot: (sid) => (sid === "parent-s" ? parentDoc.root : sid === "child-s" ? childDoc.root : null),
      readBytes: (sid, file) =>
        sid === "parent-s" && file.id === "att-parent-1" ? new TextEncoder().encode("hello") : null,
    });

    expect(await port.listFiles("child-s")).toEqual([att]);
    const read = await port.readFileBytes("child-s", "att-parent-1");
    expect(new TextDecoder().decode(read?.bytes)).toBe("hello");

    parentDoc.destroy();
    childDoc.destroy();
  });
});
