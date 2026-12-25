/**
 * Identity of a non-image file attachment on a user turn. The bytes live in
 * the session's blob store (or host attachment store), keyed by `id`/`sha256`.
 * This compact metadata record is what syncs on the session document.
 */
import { z } from "zod";

export const USER_ATTACHMENT_KINDS = [
  "text",
  "markdown",
  "csv",
  "json",
  "pdf",
  "docx",
  "doc",
  "xlsx",
  "xls",
  "rtf",
  "odt",
  "ods",
  "zip",
  "code",
  "binary",
] as const;

export type UserAttachmentKind = (typeof USER_ATTACHMENT_KINDS)[number];

export const userAttachmentKindSchema = z.enum(USER_ATTACHMENT_KINDS);

export const userAttachmentPreviewSchema = z
  .object({
    blobId: z.string().regex(/^[0-9a-f]{64}$/),
    mime: z.enum(["image/webp", "image/png", "image/jpeg"]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();

export type UserAttachmentPreview = z.infer<typeof userAttachmentPreviewSchema>;

export const userAttachmentMetaSchema = z
  .object({
    pageCount: z.number().int().nonnegative().optional(),
    scanNeededPages: z.array(z.number().int().positive()).max(500).optional(),
    sheets: z.array(z.string().max(120)).max(100).optional(),
    sections: z.array(z.string().max(160)).max(100).optional(),
    archiveEntries: z.number().int().nonnegative().optional(),
    encoding: z.string().max(40).optional(),
    inlined: z.boolean().optional(),
    preview: userAttachmentPreviewSchema.optional(),
    previewText: z.string().max(240).optional(),
  })
  .strict();

export type UserAttachmentMeta = z.infer<typeof userAttachmentMetaSchema>;

export const userAttachmentIdentitySchema = z
  .object({
    id: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(512),
    mime: z.string().trim().min(1).max(200),
    size: z.number().int().nonnegative(),
    kind: userAttachmentKindSchema,
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    summary: z.string().max(512).optional(),
    meta: userAttachmentMetaSchema.optional(),
  })
  .strict();

const userAttachmentListSchema = z.array(userAttachmentIdentitySchema);

export type UserAttachmentIdentity = z.infer<typeof userAttachmentIdentitySchema>;

/** Parse a single serialized attachment record; returns null on blank or corrupt text. */
export function parseUserAttachment(text: string | null | undefined): UserAttachmentIdentity | null {
  const trimmed = (text ?? "").trim();
  if (trimmed === "") return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const result = userAttachmentIdentitySchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function userAttachmentJson(attachment: UserAttachmentIdentity): string {
  return JSON.stringify(attachment);
}

/** Blank, legacy, and corrupt text are no attachments. */
export function parseUserAttachments(text: string | null | undefined): readonly UserAttachmentIdentity[] {
  const trimmed = (text ?? "").trim();
  if (trimmed === "" || trimmed === "[]") return [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const result = userAttachmentListSchema.safeParse(parsed);
    return result.success ? result.data : [];
  } catch {
    return [];
  }
}

export function userAttachmentsJson(attachments: readonly UserAttachmentIdentity[]): string {
  return JSON.stringify(attachments);
}
