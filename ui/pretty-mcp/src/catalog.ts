/* eslint-disable security/detect-non-literal-fs-filename -- catalog dir is a CLI argument */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  catalogSlug,
  fileFromServer,
  parseCalibration,
  parseCatalogFile,
  shippedCatalogIndex,
  type CatalogIndex,
} from "./catalog-core.js";
import { isCovered } from "./schema.js";
import type { Calibration, CatalogFile } from "./types.js";

export {
  calibratedServerFromCatalogFile,
  calibratedToolFromEntry,
  candidateFromCalibrated,
  catalogSlug,
  fileFromServer,
  lookupCatalogTool,
  parseCalibration,
  parseCatalogFile,
  shippedCatalogIndex,
  uncoveredFrom,
  uncoveredSerializersFrom,
  type CatalogIndex,
} from "./catalog-core.js";

export function catalogPath(catalogDir: string, id: string): string {
  return path.join(catalogDir, `${catalogSlug(id)}.json`);
}

export async function readCatalogFile(filePath: string): Promise<CatalogFile | undefined> {
  if (!existsSync(filePath)) return undefined;
  return parseCatalogFile(JSON.parse(await readFile(filePath, "utf8")) as unknown);
}

export async function writeCatalogFile(filePath: string, file: CatalogFile): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(file, null, 2)}\n`);
}

export async function loadCatalogDir(catalogDir: string): Promise<Map<string, CatalogFile>> {
  const out = new Map<string, CatalogFile>();
  if (!existsSync(catalogDir)) return out;
  const names = await readdir(catalogDir);
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = await readCatalogFile(path.join(catalogDir, name));
    if (file !== undefined) out.set(file.id, file);
  }
  return out;
}

/** Catalog JSON next to this package (src or dist). */
export function installedCatalogDir(): string {
  return path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "catalog");
}

export function loadCatalogDirSync(catalogDir: string): Map<string, CatalogFile> {
  const out = new Map<string, CatalogFile>();
  if (!existsSync(catalogDir)) return out;
  for (const name of readdirSync(catalogDir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const file = parseCatalogFile(JSON.parse(readFileSync(path.join(catalogDir, name), "utf8")) as unknown);
      out.set(file.id, file);
    } catch {
      /* skip unreadable rows */
    }
  }
  return out;
}

export function catalogIndex(dir?: string): CatalogIndex {
  if (dir === undefined) return shippedCatalogIndex();
  return { byId: loadCatalogDirSync(dir) };
}

export async function generateCatalog(
  calibration: Calibration,
  catalogDir: string,
): Promise<{ written: number; covered: number; uncovered: number; stale: number }> {
  let written = 0;
  let covered = 0;
  let uncovered = 0;
  let stale = 0;
  for (const server of calibration.servers) {
    const dest = catalogPath(catalogDir, server.id);
    const previous = await readCatalogFile(dest);
    const next = fileFromServer(server, previous);
    await writeCatalogFile(dest, next);
    written += 1;
    for (const tool of Object.values(next.tools)) {
      if (tool.stale === true) stale += 1;
      else if (isCovered(tool.question, tool.effect)) covered += 1;
      else uncovered += 1;
    }
  }
  return { written, covered, uncovered, stale };
}

export async function loadCalibration(filePath: string): Promise<Calibration> {
  if (!existsSync(filePath)) throw new Error(`no calibration at ${filePath}; run retrieve`);
  return parseCalibration(JSON.parse(await readFile(filePath, "utf8")) as unknown);
}
