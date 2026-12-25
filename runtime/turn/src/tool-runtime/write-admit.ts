/**
 * write_file overwrite gate and admit snapshot. Effect bodies stay
 * outside this package; this is the door the guard still sees.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import { FileMutateToolJob, parseStoredBlob, type SessionRoot } from "@inhuman.tools/harness-model";
import { parseJsonRecord } from "@inhuman.tools/harness-model/json-record";
import type { WorkspaceEnvPort } from "@inhuman.tools/plugin-sdk";

import { externalizePrior } from "./blob-port.js";
import { workspaceEnvOf } from "./workspace-env.js";

const MAX_FILE_READ_BYTES = 4 * 1024 * 1024;

const OVERWRITE_EXISTING_DOOR =
  "tried to overwrite the existing file, use write_file with the overwriteExisting flag if you need that to happen";

export function overwriteExistingDoor(pathText: string): string {
  return `write_file: ${pathText} exists — ${OVERWRITE_EXISTING_DOOR}`;
}

/** True only for boolean true or the string "true". Missing / false → door on exist. */
export function overwriteExistingOf(args: unknown): boolean {
  if (args == null || typeof args !== "object") return false;
  const rec = args as Record<string, unknown>;
  const value = rec.overwriteExisting ?? rec.overwrite_existing ?? rec.overwrite;
  return value === true || value === "true";
}

/** Tape line annotation. Line 1 is omitted. */
export function lineStartOfSpan(file: string | null | undefined, span: string): number | null {
  if (file == null || span === "") return null;
  let idx = file.indexOf(span);
  if (idx === -1) {
    const firstLine = span.split("\n")[0] ?? "";
    if (firstLine === "" || firstLine === span) return null;
    idx = file.indexOf(firstLine);
  }
  if (idx === -1) return null;
  let line = 1;
  for (let i = 0; i < idx; i++) if (file[i] === "\n") line++;
  return line <= 1 ? null : line;
}

/** NUL-free UTF-8 under the read budget. Empty file is "". */
export function priorTextSync(target: string): string | null {
  try {
    const info = statSync(target);
    if (!info.isFile() || info.size > MAX_FILE_READ_BYTES) return null;
    const buf = readFileSync(target);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

type WriteAdmitSnap = {
  /** `null` means we could not tell — not a definite miss. */
  readonly existed: boolean | null;
  readonly priorContent: string | null;
  readonly refuse: string | null;
};

function insideRoot(root: string, file: string): boolean {
  const from = path.relative(root, file);
  return from === "" || (!from.startsWith("..") && !path.isAbsolute(from));
}

/**
 * Admit runs before any license. Only a path that stays inside the workspace, links resolved, may
 * be read or probed here; anything else is left to the licensed body, which captures prior content
 * after approval and keeps the overwrite door.
 */
export function writeFileAdmitSnap(root: string, argsJson: string, env?: WorkspaceEnvPort): WriteAdmitSnap {
  const args = parseJsonRecord(argsJson === "" ? "{}" : argsJson);
  const raw = args !== null && typeof args.path === "string" ? args.path : "";
  if (raw.trim() === "") return { existed: null, priorContent: null, refuse: null };
  const unknown: WriteAdmitSnap = { existed: null, priorContent: null, refuse: null };

  if (env?.probeWriteTarget == null) return unknown;
  const baseInput = env.logicalRoot.trim() || root;
  if (baseInput.trim() === "") return unknown;
  const base = path.resolve(baseInput);
  const target = path.resolve(base, raw);
  if (!insideRoot(base, target)) return unknown;
  try {
    const resolvedBase = env.resolveCanonicalPathSync?.(base);
    if (env.resolveCanonicalPathSync != null && resolvedBase == null) return unknown;
    const realRoot = path.resolve(resolvedBase ?? base);
    const probe = env.probeWriteTarget(target);
    if (!probe.exists) return { existed: false, priorContent: null, refuse: null };
    const realTarget = path.resolve(probe.canonicalPath ?? env.resolveCanonicalPathSync?.(target) ?? target);
    if (!insideRoot(realRoot, realTarget)) return unknown;
    if (probe.isDirectory === true) return unknown;
    const refuse = overwriteExistingOf(args ?? {}) ? null : overwriteExistingDoor(raw);
    return { existed: true, priorContent: probe.textContent ?? null, refuse };
  } catch {
    return unknown;
  }
}

/**
 * Re-run {@link writeFileAdmitSnap} and canonical-path verification strictly AFTER
 * overlapping lane dependencies settle so `priorContent`, `priorBlobJson`,
 * `priorLineStart`, and the `write_file` overwrite door reflect true disk state.
 * Returns a refusal message if `write_file` must stop without prompting or executing.
 */
export function refreshWriteAdmitSnap(job: FileMutateToolJob, session: SessionRoot): string | null {
  const workspaceEnv = workspaceEnvOf(session);
  const fileRoot = workspaceEnv?.logicalRoot.trim() || session.path.trim();
  if (fileRoot === "") return null;
  const argsJson = JSON.stringify(job.args ?? {});
  const snap = writeFileAdmitSnap(fileRoot, argsJson, workspaceEnv);
  if (snap.existed !== null) job.existed = snap.existed;
  if (snap.priorContent !== null) {
    const unchangedInline = job.priorBlobJson === null && job.priorContent === snap.priorContent;
    let unchangedBlob = false;
    if (job.priorBlobJson !== null) {
      const existing = parseStoredBlob(job.priorBlobJson);
      if (existing !== null) {
        const bytes = Buffer.from(snap.priorContent, "utf8");
        unchangedBlob =
          existing.bytes === bytes.byteLength && existing.sha256 === createHash("sha256").update(bytes).digest("hex");
      }
    }
    if (!unchangedInline && !unchangedBlob) {
      const ext = externalizePrior(snap.priorContent);
      if ("priorBlobJson" in ext) {
        job.priorContent = null;
        job.priorBlobJson = ext.priorBlobJson;
      } else {
        job.priorContent = ext.priorContent;
        job.priorBlobJson = null;
      }
    }
    if (job.name === "edit_file") {
      const parsed = parseJsonRecord(argsJson);
      const oldString = parsed !== null && typeof parsed.old_string === "string" ? parsed.old_string : "";
      const line = lineStartOfSpan(snap.priorContent, oldString);
      job.priorLineStart = line;
    }
  } else if (snap.existed !== null) {
    job.priorContent = null;
    job.priorBlobJson = null;
    job.priorLineStart = null;
  }
  return job.name === "write_file" ? snap.refuse : null;
}
