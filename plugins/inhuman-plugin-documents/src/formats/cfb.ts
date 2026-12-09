import { OleFormatError } from "./errors.js";
import { toNodeBuffer } from "./spreadsheet-helpers.js";
import type { BinaryInput } from "./xlsx.js";

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

const MAXREGSECT = 0xfffffffa;
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

const DEFAULT_MAX_CFB_STREAM_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CFB_ENTRIES = 10_000;
const DEFAULT_MAX_DIFAT_SECTORS = 4_096;

export type CfbEntry = {
  readonly index: number;
  readonly name: string;
  readonly type: number;
  readonly startSector: number;
  readonly size: number;
};

export type CfbParseOptions = {
  readonly maxStreamBytes?: number;
  readonly maxEntries?: number;
};

export type CfbContainer = {
  readonly majorVersion: number;
  readonly sectorSize: number;
  readonly miniSectorSize: number;
  readonly miniStreamCutoffSize: number;
  readonly entries: readonly CfbEntry[];
  hasStream(name: string): boolean;
  listStreams(): readonly string[];
  getEntry(name: string): CfbEntry | null;
  readStream(name: string, maxBytes?: number): Uint8Array | null;
};

function isCfbMagic(buf: Buffer): boolean {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (buf[i] !== CFB_MAGIC[i]) return false;
  }
  return true;
}

/**
 * Parses an OLE2 Compound File Binary (`D0 CF 11 E0 A1 B1 1A E1`) container in pure TypeScript
 * with FAT/DIFAT/MiniFAT cycle protection and bounded memory limits.
 */
export function parseCfbBuffer(input: BinaryInput, options: CfbParseOptions = {}): CfbContainer {
  const buf = toNodeBuffer(input);
  const maxStreamBytes = options.maxStreamBytes ?? DEFAULT_MAX_CFB_STREAM_BYTES;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_CFB_ENTRIES;

  OleFormatError.invariant(buf.length >= 512 && isCfbMagic(buf), "OLE_INVALID_INPUT", "Файл не является корректным OLE2-контейнером.");

  const majorVersion = buf.readUInt16LE(0x1a);
  const byteOrder = buf.readUInt16LE(0x1c);
  OleFormatError.invariant(byteOrder === 0xfffe, "OLE_INVALID_INPUT", "Некорректный порядок байтов в заголовке OLE2.");

  const sectorShift = buf.readUInt16LE(0x1e);
  const miniSectorShift = buf.readUInt16LE(0x20);
  OleFormatError.invariant(
    sectorShift >= 7 && sectorShift <= 16,
    "OLE_INVALID_INPUT",
    `Недопустимый размер сектора OLE2 (shift=${sectorShift}).`,
  );
  OleFormatError.invariant(
    miniSectorShift >= 4 && miniSectorShift < sectorShift,
    "OLE_INVALID_INPUT",
    `Недопустимый размер мини-сектора OLE2 (shift=${miniSectorShift}).`,
  );

  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  OleFormatError.invariant(buf.length >= sectorSize, "OLE_INVALID_INPUT", "OLE2-контейнер усечён в заголовке.");

  const numFatSectors = buf.readUInt32LE(0x2c);
  const firstDirSector = buf.readUInt32LE(0x30);
  const miniStreamCutoffSize = buf.readUInt32LE(0x38) || 4096;
  const firstMiniFatSector = buf.readUInt32LE(0x3c);
  const numMiniFatSectors = buf.readUInt32LE(0x40);
  const firstDifatSector = buf.readUInt32LE(0x44);
  const numDifatSectors = buf.readUInt32LE(0x48);

  const totalSectors = Math.ceil((buf.length - sectorSize) / sectorSize);
  const readSectorSlice = (secId: number): Buffer => {
    OleFormatError.invariant(secId <= MAXREGSECT, "OLE_INVALID_INPUT", `Некорректный номер сектора OLE2 (${secId}).`);
    const offset = (secId + 1) * sectorSize;
    OleFormatError.invariant(offset >= sectorSize && offset < buf.length, "OLE_INVALID_INPUT", `Сектор OLE2 ${secId} выходит за пределы файла.`);
    return buf.subarray(offset, Math.min(offset + sectorSize, buf.length));
  };

  // 1. Collect FAT sector indices from header DIFAT (109 entries) + DIFAT chain
  const fatSectorIds: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    if (numFatSectors > 0 && fatSectorIds.length >= numFatSectors) break;
    const secId = buf.readUInt32LE(0x4c + i * 4);
    if (secId === FREESECT || secId === ENDOFCHAIN) break;
    if (secId <= MAXREGSECT) fatSectorIds.push(secId);
  }

  if (firstDifatSector <= MAXREGSECT && numDifatSectors > 0) {
    OleFormatError.invariant(
      numDifatSectors <= DEFAULT_MAX_DIFAT_SECTORS,
      "OLE_INVALID_INPUT",
      "Превышен лимит DIFAT-секторов в OLE2-контейнере.",
    );
    const visitedDifat = new Set<number>();
    const entriesPerDifat = (sectorSize >>> 2) - 1;
    let curDifat = firstDifatSector;
    for (let step = 0; step < numDifatSectors && curDifat <= MAXREGSECT; step += 1) {
      OleFormatError.invariant(!visitedDifat.has(curDifat), "OLE_INVALID_INPUT", "Обнаружен цикл в цепочке DIFAT OLE2.");
      visitedDifat.add(curDifat);
      const sec = readSectorSlice(curDifat);
      OleFormatError.invariant(sec.length === sectorSize, "OLE_INVALID_INPUT", "Усечённый DIFAT-сектор в OLE2.");
      for (let j = 0; j < entriesPerDifat; j += 1) {
        if (fatSectorIds.length >= numFatSectors) break;
        const fatId = sec.readUInt32LE(j * 4);
        if (fatId !== FREESECT && fatId <= MAXREGSECT) {
          fatSectorIds.push(fatId);
        }
      }
      if (fatSectorIds.length >= numFatSectors) break;
      curDifat = sec.readUInt32LE(entriesPerDifat * 4);
    }
  }

  OleFormatError.invariant(fatSectorIds.length > 0, "OLE_INVALID_INPUT", "В OLE2-контейнере отсутствуют сектора FAT.");

  // 2. Build FAT array
  const intsPerSector = sectorSize >>> 2;
  const maxFatEntries = (totalSectors + 2) * intsPerSector;
  OleFormatError.invariant(
    fatSectorIds.length * intsPerSector <= Math.max(maxFatEntries, 1_048_576),
    "OLE_INVALID_INPUT",
    "Таблица FAT OLE2 превышает допустимый размер.",
  );
  const fat = new Uint32Array(fatSectorIds.length * intsPerSector);
  for (let i = 0; i < fatSectorIds.length; i += 1) {
    const sec = readSectorSlice(fatSectorIds[i]!);
    const availableInts = sec.length >>> 2;
    const base = i * intsPerSector;
    for (let j = 0; j < availableInts; j += 1) {
      fat[base + j] = sec.readUInt32LE(j * 4);
    }
  }

  const readFatChain = (startSector: number, byteLimit: number, targetSize?: number): Buffer => {
    if (startSector === ENDOFCHAIN || startSector === FREESECT) return Buffer.alloc(0);
    const chunks: Buffer[] = [];
    const visited = new Set<number>();
    let total = 0;
    let sec = startSector;
    while (sec <= MAXREGSECT) {
      OleFormatError.invariant(!visited.has(sec), "OLE_INVALID_INPUT", "Обнаружен цикл в цепочке секторов FAT OLE2.");
      visited.add(sec);
      const slice = readSectorSlice(sec);
      total += slice.length;
      OleFormatError.invariant(total <= byteLimit, "OLE_INVALID_INPUT", `Поток OLE2 превышает лимит (${byteLimit} байт).`);
      chunks.push(slice);
      if (targetSize !== undefined && total >= targetSize) break;
      const next = sec < fat.length ? fat[sec]! : ENDOFCHAIN;
      if (next === ENDOFCHAIN || next === FREESECT) break;
      sec = next;
    }
    const joined = Buffer.concat(chunks, total);
    return targetSize !== undefined && joined.length > targetSize ? joined.subarray(0, targetSize) : joined;
  };

  // 3. Parse directory entries
  const dirBytes = readFatChain(firstDirSector, maxEntries * 128);
  const dirCount = Math.floor(dirBytes.length / 128);
  const entries: CfbEntry[] = [];
  let rootEntry: CfbEntry | null = null;

  for (let idx = 0; idx < dirCount; idx += 1) {
    const off = idx * 128;
    const objectType = dirBytes[off + 66]!;
    if (objectType === 0) continue;

    const rawNameLen = dirBytes.readUInt16LE(off + 64);
    const nameByteLen = Math.min(rawNameLen, 64);
    const effectiveBytes = nameByteLen >= 2 ? nameByteLen - 2 : 0;
    const name = dirBytes.subarray(off, off + effectiveBytes).toString("utf16le").replace(/\0+$/, "");
    const startSector = dirBytes.readUInt32LE(off + 116);
    let streamSize = dirBytes.readUInt32LE(off + 120);
    if (majorVersion >= 4) {
      const size64 = dirBytes.readBigUInt64LE(off + 120);
      streamSize = size64 > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(size64);
    }

    const entry: CfbEntry = {
      index: idx,
      name,
      type: objectType,
      startSector,
      size: streamSize,
    };
    entries.push(entry);
    if (objectType === 5 && rootEntry === null) {
      rootEntry = entry;
    }
  }

  // Lazy MiniStream + MiniFAT cache
  let cachedMiniStream: Buffer | null = null;
  let cachedMiniFat: Uint32Array | null = null;

  const ensureMiniStream = () => {
    if (cachedMiniStream !== null && cachedMiniFat !== null) {
      return { miniStream: cachedMiniStream, miniFat: cachedMiniFat };
    }
    if (!rootEntry || rootEntry.size === 0 || rootEntry.startSector === ENDOFCHAIN || rootEntry.startSector === FREESECT) {
      cachedMiniStream = Buffer.alloc(0);
      cachedMiniFat = new Uint32Array(0);
      return { miniStream: cachedMiniStream, miniFat: cachedMiniFat };
    }
    cachedMiniStream = readFatChain(rootEntry.startSector, maxStreamBytes, rootEntry.size);
    if (firstMiniFatSector <= MAXREGSECT && numMiniFatSectors > 0) {
      const miniFatBytes = readFatChain(firstMiniFatSector, Math.min(maxStreamBytes, numMiniFatSectors * sectorSize));
      const count = miniFatBytes.length >>> 2;
      const arr = new Uint32Array(count);
      for (let i = 0; i < count; i += 1) {
        arr[i] = miniFatBytes.readUInt32LE(i * 4);
      }
      cachedMiniFat = arr;
    } else {
      cachedMiniFat = new Uint32Array(0);
    }
    return { miniStream: cachedMiniStream, miniFat: cachedMiniFat };
  };

  const readMiniChain = (startSector: number, size: number, byteLimit: number): Buffer => {
    if (size === 0 || startSector === ENDOFCHAIN || startSector === FREESECT) return Buffer.alloc(0);
    OleFormatError.invariant(size <= byteLimit, "OLE_INVALID_INPUT", `Мини-поток OLE2 превышает лимит (${byteLimit} байт).`);
    const { miniStream, miniFat } = ensureMiniStream();
    const chunks: Buffer[] = [];
    const visited = new Set<number>();
    let total = 0;
    let sec = startSector;
    while (sec <= MAXREGSECT) {
      OleFormatError.invariant(!visited.has(sec), "OLE_INVALID_INPUT", "Обнаружен цикл в цепочке MiniFAT OLE2.");
      visited.add(sec);
      const off = sec * miniSectorSize;
      OleFormatError.invariant(off >= 0 && off < miniStream.length, "OLE_INVALID_INPUT", `Мини-сектор ${sec} выходит за пределы MiniStream.`);
      const slice = miniStream.subarray(off, Math.min(off + miniSectorSize, miniStream.length));
      total += slice.length;
      OleFormatError.invariant(total <= byteLimit, "OLE_INVALID_INPUT", `Мини-поток OLE2 превышает лимит (${byteLimit} байт).`);
      chunks.push(slice);
      if (total >= size) break;
      const next = sec < miniFat.length ? miniFat[sec]! : ENDOFCHAIN;
      if (next === ENDOFCHAIN || next === FREESECT) break;
      sec = next;
    }
    const joined = Buffer.concat(chunks, total);
    return joined.length > size ? joined.subarray(0, size) : joined;
  };

  const getEntry = (name: string): CfbEntry | null => {
    const exact = entries.find((e) => e.type === 2 && e.name === name);
    if (exact) return exact;
    const lower = name.toLowerCase();
    return entries.find((e) => e.type === 2 && e.name.toLowerCase() === lower) ?? null;
  };

  return {
    majorVersion,
    sectorSize,
    miniSectorSize,
    miniStreamCutoffSize,
    entries,
    hasStream(name: string): boolean {
      return getEntry(name) !== null;
    },
    listStreams(): readonly string[] {
      return entries.filter((e) => e.type === 2).map((e) => e.name);
    },
    getEntry,
    readStream(name: string, streamLimit = maxStreamBytes): Uint8Array | null {
      const entry = getEntry(name);
      if (!entry) return null;
      if (entry.size === 0) return new Uint8Array(0);
      OleFormatError.invariant(entry.size <= streamLimit, "OLE_INVALID_INPUT", `Поток "${entry.name}" превышает лимит (${streamLimit} байт).`);
      const data =
        entry.size < miniStreamCutoffSize
          ? readMiniChain(entry.startSector, entry.size, streamLimit)
          : readFatChain(entry.startSector, streamLimit, entry.size);
      return new Uint8Array(data);
    },
  };
}
