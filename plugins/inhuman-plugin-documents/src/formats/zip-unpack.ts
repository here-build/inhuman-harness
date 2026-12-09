import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import type { DocumentDigest, DocumentDigestArchiveEntry } from "../types.js";
import yauzl from "yauzl";

import { ZipFormatError } from "./errors.js";
import {
  DEFAULT_MAX_ZIP_COMPRESSION_RATIO,
  DEFAULT_MAX_ZIP_ENTRIES,
  DEFAULT_MAX_ZIP_ENTRY_BYTES,
  DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES,
  DEFAULT_MIN_RATIO_CHECK_BYTES,
  hasUnsafeZipPath,
  type BinaryInput,
  type ZipPreflightOptions,
  type ZipPreflightSummary,
} from "./xlsx.js";

export type ZipEntryEncoding = "utf-8" | "ascii" | "cp866" | "windows-1251";

export type UnpackedZipFile = {
  readonly relativePath: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly encoding: ZipEntryEncoding;
};

export type UnpackedZipResult = {
  readonly files: readonly UnpackedZipFile[];
  readonly directories: readonly string[];
  readonly skippedMacOsxPaths: readonly string[];
  readonly skippedMacOsxCount: number;
  readonly summary: ZipPreflightSummary;
};

const MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  odt: "application/vnd.oasis.opendocument.text",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroEnabled.12",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  html: "text/html",
  htm: "text/html",
  json: "application/json",
  xml: "application/xml",
  rtf: "application/rtf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  zip: "application/zip",
};

function guessMimeFromName(name: string): string {
  const ext = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  return (ext && MIME_BY_EXT[ext]) ?? "application/octet-stream";
}

function toNodeBuffer(input: BinaryInput): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
}

const RU_LETTER_FREQ_WEIGHT: Record<string, number> = {
  о: 0.45,
  е: 0.4,
  а: 0.38,
  и: 0.35,
  н: 0.32,
  т: 0.3,
  с: 0.26,
  р: 0.23,
  в: 0.22,
  л: 0.21,
  к: 0.17,
  м: 0.16,
  д: 0.15,
  п: 0.14,
  у: 0.13,
  я: 0.1,
  ы: 0.09,
  ь: 0.09,
  г: 0.08,
  з: 0.08,
  б: 0.08,
  ч: 0.07,
  й: 0.06,
  х: 0.05,
  ж: 0.05,
  ш: 0.04,
  ю: 0.03,
  ц: 0.02,
  щ: 0.02,
  э: 0.02,
  ф: 0.01,
  ё: 0.01,
  ъ: 0.0,
};

const COMMON_RU_BIGRAMS = new Set<string>([
  "ст", "но", "то", "на", "ен", "ов", "ни", "ра", "ко", "ро", "ка", "по", "ос", "во", "пр",
  "та", "те", "ре", "ор", "не", "ва", "ер", "ан", "ал", "ве", "го", "да", "де", "ди", "до",
  "ел", "ем", "ет", "за", "зд", "зи", "ид", "из", "ил", "им", "ин", "ир", "ис", "ит", "ки",
  "кт", "ла", "ле", "ли", "ло", "лу", "ма", "ме", "ми", "мо", "му", "мн", "нн", "нс", "нт",
  "ны", "об", "од", "ой", "ок", "ол", "ом", "он", "оп", "от", "па", "пе", "пи", "пл", "ри",
  "ру", "ры", "са", "св", "се", "си", "ск", "сл", "см", "со", "сп", "ср", "су", "ти", "тр",
  "ту", "ты", "уд", "ул", "ум", "уп", "ур", "ус", "ут", "уч", "фа", "фо", "ха", "це", "ча",
  "че", "чи", "чт", "ша", "ши", "шк", "эк", "эл", "яв", "яз", "ям", "ят", "ак", "ам", "ар",
  "ас", "ат", "ба", "бе", "би", "бо", "бу", "бы", "ви", "вы", "га", "ге", "ги", "гл", "гр",
  "ду", "ек", "ес", "ёт", "же", "жи", "ку", "ля", "на", "ня", "ся", "ть", "ца", "ци", "яя",
]);

function scoreDecodedFilename(text: string, isStrictUtf8: boolean): number {
  let score = isStrictUtf8 ? 5 : 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\uFFFD" || (code >= 0x0080 && code <= 0x009f)) {
      score -= 15;
    } else if (code >= 0x2500 && code <= 0x259f) {
      // Box drawing / block elements (classic UTF-8 or Win-1251 misdecoded as CP866)
      score -= 12;
    } else if (
      (code >= 0x0400 && code <= 0x040f && code !== 0x0401) ||
      (code >= 0x0450 && code <= 0x045f && code !== 0x0451) ||
      code === 0x0490 ||
      code === 0x0491
    ) {
      // Rare/non-Russian Cyrillic (e.g., Serbian/Ukrainian letters Ґ/ґ from CP866 misdecoded as Win-1251)
      score -= 10;
    } else if (code >= 0x00a0 && code <= 0x00ff) {
      // Latin-1 symbols/accents
      score -= 8;
    } else if (
      code === 0x201a ||
      code === 0x201e ||
      code === 0x2026 ||
      code === 0x2020 ||
      code === 0x2021 ||
      code === 0x2030 ||
      code === 0x2039 ||
      code === 0x203a ||
      code === 0x2018 ||
      code === 0x2019 ||
      code === 0x201c ||
      code === 0x201d ||
      code === 0x2022 ||
      code === 0x2122 ||
      code === 0x20ac ||
      code === 0x2116 ||
      code === 0x2219 ||
      code === 0x221a ||
      code === 0x25a0 ||
      code === 0x00a4 ||
      code === 0x00a6
    ) {
      score -= 8;
    } else if ((code >= 0x0430 && code <= 0x044f) || code === 0x0451) {
      // Russian lowercase Cyrillic weighted by letter frequency
      score += 3 + (RU_LETTER_FREQ_WEIGHT[ch] ?? 0.05);
    } else if ((code >= 0x0410 && code <= 0x042f) || code === 0x0401) {
      // Russian uppercase Cyrillic weighted by letter frequency
      score += 2 + (RU_LETTER_FREQ_WEIGHT[ch.toLowerCase()] ?? 0.05);
    } else if ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39)) {
      score += 1;
    } else if ("/_-. ()[]".includes(ch)) {
      score += 0.5;
    }
  }

  const runs = text.match(/[а-яёА-ЯЁ]+/g);
  if (runs) {
    for (const run of runs) {
      const lower = run.toLowerCase();
      const hasLower = /[а-яё]/.test(run);
      if (run.length >= 3 && hasLower && !/[аеёиоуыэюя]/.test(lower)) {
        score -= 2.0;
      }
      if (/^[ъьы]/.test(lower)) score -= 1.5;
      if (/^й[^аеёиоуыэюя]/.test(lower)) score -= 1.5;
      if (/[аеёиоуыэюя][ъы]/.test(lower)) score -= 1.5;
      if (/ъ(?![еёюя])/.test(lower)) score -= 1.5;
      if (/ьь/.test(lower)) score -= 1.5;
      if (/[жшчщ][ыяю]/.test(lower)) score -= 1.2;
      if (hasLower && /[бвгджзклмнпрстфхцчшщ]{3,}$/.test(lower) && !/(?:ств|нт|ст|ск|зд|рд|нд|мб)$/.test(lower)) {
        score -= 1.0;
      }
      for (let i = 0; i < lower.length - 1; i += 1) {
        if (COMMON_RU_BIGRAMS.has(lower.slice(i, i + 2))) {
          score += 0.25;
        }
      }
    }
  }

  return score;
}

type AnalyzedEntryName = {
  readonly path: string;
  readonly encoding: ZipEntryEncoding;
  readonly isLegacyCandidate: boolean;
  readonly cp866Score: number;
  readonly win1251Score: number;
};

function analyzeZipEntryName(
  rawNameBytes: Buffer,
  generalPurposeBitFlag: number,
  extraFields?: ReadonlyArray<{ readonly id: number; readonly data: Buffer }>,
  preferredLegacyEncoding?: "cp866" | "windows-1251",
): AnalyzedEntryName {
  // 1. Check Info-ZIP Unicode Path extra field (0x7075)
  if (extraFields) {
    for (const field of extraFields) {
      if (field.id === 0x7075 && field.data.length >= 6 && field.data[0] === 1) {
        const expectedCrc = field.data.readUInt32LE(1);
        const actualCrc = crc32(rawNameBytes) >>> 0;
        if (expectedCrc === actualCrc) {
          const decoded = field.data.subarray(5).toString("utf8").normalize("NFC");
          return {
            path: decoded.replace(/\\/g, "/"),
            encoding: "utf-8",
            isLegacyCandidate: false,
            cp866Score: 0,
            win1251Score: 0,
          };
        }
      }
    }
  }

  // 2. General purpose bit 11 (UTF-8 flag)
  if ((generalPurposeBitFlag & 0x0800) !== 0) {
    return {
      path: new TextDecoder("utf-8").decode(rawNameBytes).normalize("NFC").replace(/\\/g, "/"),
      encoding: "utf-8",
      isLegacyCandidate: false,
      cp866Score: 0,
      win1251Score: 0,
    };
  }

  // 3. Pure ASCII
  if (rawNameBytes.every((b) => b < 0x80)) {
    return {
      path: rawNameBytes.toString("ascii").normalize("NFC").replace(/\\/g, "/"),
      encoding: "ascii",
      isLegacyCandidate: false,
      cp866Score: 0,
      win1251Score: 0,
    };
  }

  // 4. Score strict UTF-8, CP866 (ibm866), and Windows-1251
  let utf8Cand: { readonly text: string; readonly encoding: ZipEntryEncoding; readonly score: number } | null = null;
  try {
    const utf8Text = new TextDecoder("utf-8", { fatal: true }).decode(rawNameBytes);
    utf8Cand = {
      text: utf8Text.normalize("NFC"),
      encoding: "utf-8",
      score: scoreDecodedFilename(utf8Text, true),
    };
  } catch {
    // Not valid UTF-8
  }

  const cp866Decoded = new TextDecoder("ibm866").decode(rawNameBytes);
  const cp866Cand = {
    text: cp866Decoded.normalize("NFC"),
    encoding: "cp866" as const,
    score: scoreDecodedFilename(cp866Decoded, false),
  };

  const win1251Decoded = new TextDecoder("windows-1251").decode(rawNameBytes);
  const win1251Cand = {
    text: win1251Decoded.normalize("NFC"),
    encoding: "windows-1251" as const,
    score: scoreDecodedFilename(win1251Decoded, false),
  };

  const bestLegacyScore = Math.max(cp866Cand.score, win1251Cand.score);
  const utf8Won = utf8Cand !== null && utf8Cand.score > bestLegacyScore;

  if (!utf8Won && preferredLegacyEncoding && Math.abs(cp866Cand.score - win1251Cand.score) < 3.0) {
    const chosen = preferredLegacyEncoding === "windows-1251" ? win1251Cand : cp866Cand;
    return {
      path: chosen.text.replace(/\\/g, "/"),
      encoding: chosen.encoding,
      isLegacyCandidate: true,
      cp866Score: cp866Cand.score,
      win1251Score: win1251Cand.score,
    };
  }

  const candidates = [...(utf8Cand ? [utf8Cand] : []), cp866Cand, win1251Cand];
  candidates.sort((a, b) => b.score - a.score);
  const winner = candidates[0]!;
  return {
    path: winner.text.replace(/\\/g, "/"),
    encoding: winner.encoding,
    isLegacyCandidate: !utf8Won,
    cp866Score: cp866Cand.score,
    win1251Score: win1251Cand.score,
  };
}

export function decodeZipEntryName(
  rawNameBytes: Buffer,
  generalPurposeBitFlag: number,
  extraFields?: ReadonlyArray<{ readonly id: number; readonly data: Buffer }>,
  preferredLegacyEncoding?: "cp866" | "windows-1251",
): { readonly path: string; readonly encoding: ZipEntryEncoding } {
  const analyzed = analyzeZipEntryName(rawNameBytes, generalPurposeBitFlag, extraFields, preferredLegacyEncoding);
  return { path: analyzed.path, encoding: analyzed.encoding };
}

function isMacOsxJunkPath(normalizedPath: string): boolean {
  const segments = normalizedPath.replace(/\/+$/, "").split("/");
  return segments.some((seg) => seg === "__MACOSX" || seg.startsWith("._") || seg.toLowerCase() === ".ds_store");
}

function isUnixSymlinkEntry(entry: yauzl.Entry): boolean {
  const madeByOs = entry.versionMadeBy >> 8;
  const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
  return (madeByOs === 3 || madeByOs === 19 || madeByOs === 0) && unixType === 0o120000;
}

function hasAppleDoubleMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x05 &&
    bytes[2] === 0x16 &&
    (bytes[3] === 0x07 || bytes[3] === 0x00)
  );
}

function sanitizeZipEntryPath(rawPath: string): string {
  const isDir = rawPath.endsWith("/");
  const cleaned = rawPath
    .split("/")
    .map((segment) => segment.replace(/[\u0000-\u001f\u007f]/g, " ").trim())
    .filter((segment) => segment !== "")
    .join("/")
    .normalize("NFC");
  if (cleaned === "") {
    return isDir ? "" : "file";
  }
  return isDir ? `${cleaned}/` : cleaned;
}

/**
 * Unpacks a `.zip` archive using `yauzl` (`decodeStrings: false`), decoding `CP866` / `Windows-1251` / macOS NFD filenames
 * to UTF-8 NFC, filtering `__MACOSX`/`._*`/AppleDouble entries, and enforcing zip-bomb & encryption guards.
 */
export async function unpackZipBuffer(
  input: BinaryInput,
  options: ZipPreflightOptions = {},
): Promise<UnpackedZipResult> {
  const buffer = toNodeBuffer(input);
  ZipFormatError.invariant(buffer.byteLength >= 22, "INVALID_ZIP", "Архив ZIP пуст или повреждён.");

  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ZIP_ENTRIES;
  const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ZIP_ENTRY_BYTES;
  const maxUncompressedBytes = options.maxUncompressedBytes ?? DEFAULT_MAX_ZIP_UNCOMPRESSED_BYTES;
  const maxCompressionRatio = options.maxCompressionRatio ?? DEFAULT_MAX_ZIP_COMPRESSION_RATIO;
  const minRatioCheckBytes = options.minRatioCheckBytes ?? DEFAULT_MIN_RATIO_CHECK_BYTES;

  return new Promise<UnpackedZipResult>((resolve, reject) => {
    yauzl.fromBuffer(
      buffer,
      { lazyEntries: true, decodeStrings: false, autoClose: false, validateEntrySizes: true },
      (openErr, zipfile) => {
        if (openErr || !zipfile) {
          reject(new ZipFormatError("INVALID_ZIP", "Файл не является корректным ZIP-архивом.", { cause: openErr }));
          return;
        }

        let settled = false;
        let entryCount = 0;
        let totalUncompressed = 0;
        let maxObservedRatio = 0;
        let skippedMacOsxCount = 0;
        const files: UnpackedZipFile[] = [];
        const directories: string[] = [];
        const skippedMacOsxPaths: string[] = [];

        const fail = (error: ZipFormatError) => {
          if (settled) return;
          settled = true;
          try {
            zipfile.close();
          } catch {
            // ignore
          }
          reject(error);
        };

        const finish = () => {
          if (settled) return;
          settled = true;
          try {
            zipfile.close();
          } catch {
            // ignore
          }
          resolve({
            files,
            directories,
            skippedMacOsxPaths,
            skippedMacOsxCount,
            summary: {
              compressedBytes: buffer.byteLength,
              uncompressedBytes: totalUncompressed,
              entryCount,
              maxObservedRatio,
            },
          });
        };

        if (zipfile.entryCount > maxEntries) {
          fail(
            new ZipFormatError("ZIP_ENTRY_LIMIT", `Архив содержит слишком много записей (${zipfile.entryCount} > ${maxEntries}).`, {
              details: { entryCount: zipfile.entryCount, maxEntries },
            }),
          );
          return;
        }

        const collectedEntries: yauzl.Entry[] = [];

        const processEntryAt = (index: number, preferredLegacyEncoding?: "cp866" | "windows-1251") => {
          if (settled) return;
          if (index >= collectedEntries.length) {
            const archiveRatio = totalUncompressed / Math.max(buffer.byteLength, 1);
            maxObservedRatio = Math.max(maxObservedRatio, archiveRatio);
            if (totalUncompressed >= minRatioCheckBytes && archiveRatio > maxCompressionRatio) {
              fail(
                new ZipFormatError(
                  "ZIP_BOMB",
                  `Превышен допустимый коэффициент сжатия архива (${archiveRatio.toFixed(1)}x > ${maxCompressionRatio}x).`,
                  { details: { archiveRatio, maxCompressionRatio } },
                ),
              );
              return;
            }
            finish();
            return;
          }

          const entry = collectedEntries[index]!;
          const rawNameBuf = Buffer.isBuffer(entry.fileName)
            ? entry.fileName
            : Buffer.from(String(entry.fileName), "latin1");
          const { path: rawDecodedPath, encoding } = decodeZipEntryName(
            rawNameBuf,
            entry.generalPurposeBitFlag,
            entry.extraFields as ReadonlyArray<{ readonly id: number; readonly data: Buffer }> | undefined,
            preferredLegacyEncoding,
          );

          if (hasUnsafeZipPath(rawDecodedPath)) {
            fail(
              new ZipFormatError("ZIP_UNSAFE_PATH", `Небезопасный путь внутри ZIP-архива: ${rawDecodedPath}.`, {
                details: { fileName: rawDecodedPath },
              }),
            );
            return;
          }

          const decodedPath = sanitizeZipEntryPath(rawDecodedPath);
          if (decodedPath === "" || hasUnsafeZipPath(decodedPath)) {
            fail(
              new ZipFormatError("ZIP_UNSAFE_PATH", `Небезопасный путь внутри ZIP-архива: ${rawDecodedPath}.`, {
                details: { fileName: rawDecodedPath },
              }),
            );
            return;
          }

          if (isUnixSymlinkEntry(entry)) {
            fail(
              new ZipFormatError("ZIP_UNSAFE_PATH", `Символическая ссылка внутри ZIP-архива запрещена: ${decodedPath}.`, {
                details: { fileName: decodedPath },
              }),
            );
            return;
          }

          if (entry.uncompressedSize > maxEntryBytes) {
            fail(
              new ZipFormatError("ZIP_ENTRY_TOO_LARGE", `Запись "${decodedPath}" превышает предел размера (${maxEntryBytes} байт).`, {
                details: { fileName: decodedPath, uncompressedSize: entry.uncompressedSize, maxEntryBytes },
              }),
            );
            return;
          }

          if (entry.uncompressedSize >= minRatioCheckBytes) {
            const headerRatio = entry.uncompressedSize / Math.max(entry.compressedSize, 1);
            if (headerRatio > maxCompressionRatio) {
              fail(
                new ZipFormatError(
                  "ZIP_BOMB",
                  `Запись "${decodedPath}" имеет подозрительный коэффициент сжатия (${headerRatio.toFixed(1)}x > ${maxCompressionRatio}x).`,
                  { details: { fileName: decodedPath, ratio: headerRatio, maxCompressionRatio } },
                ),
              );
              return;
            }
          }

          const isMacJunk = isMacOsxJunkPath(decodedPath);
          if (decodedPath.endsWith("/")) {
            if (isMacJunk) {
              skippedMacOsxCount += 1;
              skippedMacOsxPaths.push(decodedPath);
            } else {
              directories.push(decodedPath);
            }
            processEntryAt(index + 1, preferredLegacyEncoding);
            return;
          }

          zipfile.openReadStream(entry, (streamErr, stream) => {
            if (settled) {
              stream?.destroy();
              return;
            }
            if (streamErr || !stream) {
              fail(new ZipFormatError("INVALID_ZIP", `Не удалось распаковать "${decodedPath}".`, { cause: streamErr }));
              return;
            }

            let entryBytes = 0;
            let streamAborted = false;
            const chunks: Buffer[] = [];

            const abortStream = (error: ZipFormatError) => {
              if (streamAborted) return;
              streamAborted = true;
              stream.destroy();
              fail(error);
            };

            stream.on("data", (chunk: Buffer) => {
              if (settled || streamAborted) return;
              entryBytes += chunk.length;
              totalUncompressed += chunk.length;

              if (entryBytes > maxEntryBytes) {
                abortStream(
                  new ZipFormatError("ZIP_ENTRY_TOO_LARGE", `Распакованная запись "${decodedPath}" превышает ${maxEntryBytes} байт.`, {
                    details: { fileName: decodedPath, bytes: entryBytes, maxEntryBytes },
                  }),
                );
                return;
              }
              if (totalUncompressed > maxUncompressedBytes) {
                abortStream(
                  new ZipFormatError("ZIP_ARCHIVE_TOO_LARGE", `Суммарный распакованный объём архива превышает ${maxUncompressedBytes} байт.`, {
                    details: { totalUncompressed, maxUncompressedBytes },
                  }),
                );
                return;
              }
              if (entryBytes >= minRatioCheckBytes) {
                const effectiveCompressed = Math.max(1, Math.min(entry.compressedSize || buffer.byteLength, buffer.byteLength));
                const liveRatio = entryBytes / effectiveCompressed;
                const archiveLiveRatio = totalUncompressed / Math.max(buffer.byteLength, 1);
                maxObservedRatio = Math.max(maxObservedRatio, liveRatio, archiveLiveRatio);
                if (liveRatio > maxCompressionRatio || archiveLiveRatio > maxCompressionRatio) {
                  const worst = Math.max(liveRatio, archiveLiveRatio);
                  abortStream(
                    new ZipFormatError(
                      "ZIP_BOMB",
                      `Обнаружена zip-бомба в "${decodedPath}" (коэффициент ${worst.toFixed(1)}x > ${maxCompressionRatio}x).`,
                      { details: { fileName: decodedPath, ratio: worst, maxCompressionRatio } },
                    ),
                  );
                  return;
                }
              }
              if (!isMacJunk) {
                chunks.push(chunk);
              }
            });

            stream.on("error", (err) => {
              if (streamAborted || settled) return;
              fail(new ZipFormatError("INVALID_ZIP", `Ошибка потока распаковки "${decodedPath}": ${err.message}`, { cause: err }));
            });

            stream.on("end", () => {
              if (streamAborted || settled) return;
              if (entryBytes > 0) {
                const finalRatio = entryBytes / Math.max(entry.compressedSize, 1);
                maxObservedRatio = Math.max(maxObservedRatio, finalRatio);
              }
              if (isMacJunk) {
                skippedMacOsxCount += 1;
                skippedMacOsxPaths.push(decodedPath);
                processEntryAt(index + 1, preferredLegacyEncoding);
                return;
              }
              const payload = new Uint8Array(Buffer.concat(chunks));
              if (hasAppleDoubleMagic(payload)) {
                skippedMacOsxCount += 1;
                skippedMacOsxPaths.push(decodedPath);
                processEntryAt(index + 1, preferredLegacyEncoding);
                return;
              }
              const segments = decodedPath.split("/");
              const name = segments[segments.length - 1] || decodedPath;
              const sha256 = createHash("sha256").update(payload).digest("hex");
              files.push({
                relativePath: decodedPath,
                name,
                size: payload.byteLength,
                sha256,
                bytes: payload,
                mime: guessMimeFromName(name),
                encoding,
              });
              processEntryAt(index + 1, preferredLegacyEncoding);
            });
          });
        };

        zipfile.on("error", (err) => {
          const unsafePath = /(?:invalid relative path|absolute path|cannot contain|\\0)/i.test(err.message);
          fail(
            new ZipFormatError(
              unsafePath ? "ZIP_UNSAFE_PATH" : "INVALID_ZIP",
              unsafePath ? `Небезопасный путь внутри ZIP-архива: ${err.message}` : `Ошибка чтения ZIP-архива: ${err.message}`,
              { cause: err },
            ),
          );
        });

        zipfile.on("end", () => {
          if (settled) return;
          let legacyDelta = 0;
          for (const entry of collectedEntries) {
            const rawNameBuf = Buffer.isBuffer(entry.fileName)
              ? entry.fileName
              : Buffer.from(String(entry.fileName), "latin1");
            const analyzed = analyzeZipEntryName(
              rawNameBuf,
              entry.generalPurposeBitFlag,
              entry.extraFields as ReadonlyArray<{ readonly id: number; readonly data: Buffer }> | undefined,
            );
            if (analyzed.isLegacyCandidate) {
              legacyDelta += analyzed.win1251Score - analyzed.cp866Score;
            }
          }
          const preferredLegacyEncoding: "cp866" | "windows-1251" | undefined =
            Math.abs(legacyDelta) >= 2.0 ? (legacyDelta > 0 ? "windows-1251" : "cp866") : undefined;
          processEntryAt(0, preferredLegacyEncoding);
        });

        zipfile.on("entry", (entry) => {
          if (settled) return;
          entryCount += 1;
          if (entryCount > maxEntries) {
            fail(
              new ZipFormatError("ZIP_ENTRY_LIMIT", `Превышено максимальное число записей архива (${maxEntries}).`, {
                details: { entryCount, maxEntries },
              }),
            );
            return;
          }

          if ((entry.generalPurposeBitFlag & 0x1) !== 0 || entry.compressionMethod === 99) {
            fail(new ZipFormatError("ZIP_ENCRYPTED", "Архив защищён паролем или шифрованием."));
            return;
          }

          collectedEntries.push(entry);
          zipfile.readEntry();
        });

        zipfile.readEntry();
      },
    );
  });
}

/**
 * Converts an unpacked `.zip` result into a `@kley/base` `DocumentDigest` (version 1).
 */
export function toZipDocumentDigest(
  unpacked: UnpackedZipResult,
  options: { readonly fileId?: string } = {},
): DocumentDigest {
  const archiveEntries: DocumentDigestArchiveEntry[] = unpacked.files.map((file) => ({
    relativePath: file.relativePath,
    name: file.name,
    size: file.size,
    sha256: file.sha256,
    mime: file.mime,
  }));

  const fullText = unpacked.files.map((file) => `${file.relativePath} (${file.size} B)`).join("\n");

  return {
    version: 1,
    ...(options.fileId ? { fileId: options.fileId } : {}),
    kind: "archive",
    status: "ok",
    parsed: "ok",
    archiveEntries,
    fullText,
  };
}

/**
 * Extracts a single entry from a `.zip` archive by its normalized relative path,
 * reusing `unpackZipBuffer`'s zip-bomb guards and Russian filename decoding.
 */
export async function extractZipEntryBuffer(
  bytes: Uint8Array,
  relativePath: string,
): Promise<{ readonly relativePath: string; readonly name: string; readonly bytes: Uint8Array } | null> {
  const normalizedTarget = relativePath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .normalize("NFC");
  if (normalizedTarget === "") return null;
  const unpacked = await unpackZipBuffer(bytes);
  const match = unpacked.files.find(
    (entry) => entry.relativePath === normalizedTarget || entry.relativePath.normalize("NFC") === normalizedTarget,
  );
  if (!match) return null;
  return {
    relativePath: match.relativePath,
    name: match.name,
    bytes: match.bytes,
  };
}
