import { prompt } from "@inhuman.tools/harness-commons";
import { describe, expect, it } from "vitest";

import { SessionDocument } from "../SessionDocument.js";
import { SessionSystemPrompt } from "../SessionSystemPrompt.js";
import { SessionTurn } from "../turn/session-turn.js";
import {
  parseUserAttachment,
  parseUserAttachments,
  userAttachmentJson,
  userAttachmentsJson,
  type UserAttachmentIdentity,
} from "../turn/user-attachment.js";

const SAMPLE_PDF: UserAttachmentIdentity = {
  id: `${"a".repeat(64)}-1234abcd`,
  name: "contract.pdf",
  mime: "application/pdf",
  size: 12_345,
  kind: "pdf",
  sha256: "a".repeat(64),
  summary: "4 pages (1 scan page)",
  meta: {
    pageCount: 4,
    scanNeededPages: [3],
    preview: {
      blobId: "b".repeat(64),
      mime: "image/webp",
      width: 240,
      height: 320,
    },
  },
};

const SAMPLE_TXT: UserAttachmentIdentity = {
  id: "att-txt-1",
  name: "notes.txt",
  mime: "text/plain",
  size: 128,
  kind: "text",
  meta: {
    encoding: "utf-8",
    inlined: true,
    previewText: "Line 1\nLine 2",
  },
};

describe("UserAttachmentIdentity serialization and SessionRoot staging", () => {
  it("parses valid attachments and treats blank or corrupt JSON as empty", () => {
    expect(parseUserAttachments(undefined)).toEqual([]);
    expect(parseUserAttachments("")).toEqual([]);
    expect(parseUserAttachments("   ")).toEqual([]);
    expect(parseUserAttachments("[]")).toEqual([]);
    expect(parseUserAttachments("{not-json")).toEqual([]);
    expect(parseUserAttachments(JSON.stringify([{ id: "", name: "x" }]))).toEqual([]);

    const json = userAttachmentsJson([SAMPLE_PDF, SAMPLE_TXT]);
    expect(parseUserAttachments(json)).toEqual([SAMPLE_PDF, SAMPLE_TXT]);
    expect(parseUserAttachment(userAttachmentJson(SAMPLE_PDF))).toEqual(SAMPLE_PDF);
    expect(parseUserAttachment("bad")).toBeNull();
  });

  it("syncs SessionTurn.attachments without touching prompt and locates seated/staged attachments across rewind", () => {
    const doc = SessionDocument.create("s-att", "/tmp/att");
    const t1 = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      prompt: prompt.user`check pdf`,
      attachmentsJson: userAttachmentsJson([SAMPLE_PDF]),
      queue: [],
    });
    const t2 = new SessionTurn({
      turnTail: t1,
      prompt: prompt.user`follow up`,
      queue: [],
    });
    doc.root.seatHead(t2);
    doc.root.stageAttachment(SAMPLE_TXT);

    expect(t1.prompt).toBe("check pdf");
    expect(t1.attachments).toEqual([SAMPLE_PDF]);
    expect(doc.root.findSeatedOrStagedAttachment(SAMPLE_PDF.id)).toEqual(SAMPLE_PDF);
    expect(doc.root.findSeatedOrStagedAttachment(SAMPLE_TXT.id)).toEqual(SAMPLE_TXT);

    // Rewind head to before t2 (t1), and verify both t1 and tip-accessible attachments are found
    doc.root.rewindHead(t1, t2);
    expect(doc.root.findSeatedOrStagedAttachment(SAMPLE_PDF.id)).toEqual(SAMPLE_PDF);

    // Unstaging removes staged lookup
    doc.root.unstageAttachment(SAMPLE_TXT.id);
    expect(doc.root.findSeatedOrStagedAttachment(SAMPLE_TXT.id)).toBeNull();

    // Mutating setter updates JSON cleanly
    t2.attachments = [SAMPLE_TXT];
    expect(t2.attachments).toEqual([SAMPLE_TXT]);
    doc.destroy();
  });
});
