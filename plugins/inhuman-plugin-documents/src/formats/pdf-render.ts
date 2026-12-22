import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import type { DocumentDigest, FilePdfRegion } from "../types.js";
import sharp, { type OverlayOptions, type Sharp } from "sharp";
import { getDocumentProxy as getUnpdfDocumentProxy, registerImageDecoders } from "unpdf";

import { tryCropPdfRegionsNative, tryRenderPdfPageNative } from "./doc-engine-client.js";
import { detectDocumentKind } from "./document.js";
import { PdfFormatError } from "./errors.js";
import type { BinaryInput } from "./xlsx.js";

const DEFAULT_RENDER_DPI = 150;
const MIN_RENDER_DPI = 72;
const MAX_RENDER_DPI = 240;
const MAX_INPUT_PIXELS = 50_000_000;
const PNG_SIG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

export type PdfRenderFormat = "png" | "webp";

export type PdfRenderPageOptions = {
  readonly dpi?: number;
  readonly format?: PdfRenderFormat;
  readonly quality?: number;
  readonly maxDim?: number;
};

export type PdfRenderedPage = {
  readonly buffer: Buffer;
  readonly mime: "image/png" | "image/webp";
  readonly width: number;
  readonly height: number;
  readonly dpi: number;
  readonly pageCount: number;
};

export type PdfCropRegionsOptions = {
  readonly dpi?: number;
  readonly format?: PdfRenderFormat;
  readonly quality?: number;
  readonly paddingRatio?: number;
  readonly maxWidth?: number;
  readonly sourceSha256?: string;
};

export type PdfCroppedRegionsResult = {
  readonly buffer: Buffer;
  readonly mime: "image/png" | "image/webp";
  readonly width: number;
  readonly height: number;
  readonly cropHash: string;
  readonly pageCount: number;
};

export type RenderVisualDocumentPageOptions = {
  readonly name: string;
  readonly mime?: string;
  readonly page?: number;
  readonly dpi?: number;
  readonly bbox?: readonly [number, number, number, number];
  readonly maxDim?: number;
  readonly quality?: number;
};

export type RenderedVisualDocumentPage = {
  readonly mime: "image/webp";
  readonly width: number;
  readonly height: number;
  readonly page: number;
  readonly pageCount: number;
  readonly bytes: Uint8Array;
};

function clampDpi(dpi: number | undefined): number {
  const value = dpi ?? DEFAULT_RENDER_DPI;
  if (!Number.isFinite(value)) return DEFAULT_RENDER_DPI;
  return Math.max(MIN_RENDER_DPI, Math.min(MAX_RENDER_DPI, Math.round(value)));
}

function toOwnedPdfBytes(input: BinaryInput): Uint8Array {
  return input instanceof ArrayBuffer ? new Uint8Array(input.slice(0)) : new Uint8Array(input);
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 1000) / 1000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function createPngChunk(type: string, data: Uint8Array): Buffer {
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, "ascii");
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(chunk, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  chunk.writeUInt32BE(crc >>> 0, 8 + data.length);
  return chunk;
}

function encodeRgbaAsPngSync(rgba: Uint8Array, width: number, height: number): Buffer {
  const rowLen = width * 4;
  const raw = Buffer.allocUnsafe((rowLen + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const destOffset = y * (rowLen + 1);
    raw[destOffset] = 0;
    const srcOffset = y * rowLen;
    Buffer.from(rgba.buffer, rgba.byteOffset + srcOffset, rowLen).copy(raw, destOffset + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: 1 });
  return Buffer.concat([
    PNG_SIG,
    createPngChunk("IHDR", ihdr),
    createPngChunk("IDAT", compressed),
    createPngChunk("IEND", new Uint8Array(0)),
  ]);
}

function resampleRgba(
  src: Uint8Array,
  srcW: number,
  srcH: number,
  sx: number,
  sy: number,
  sw: number,
  sh: number,
  dst: Uint8Array,
  dstW: number,
  dstH: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  alpha: number,
): void {
  const startX = Math.max(0, Math.floor(dx));
  const endX = Math.min(dstW, Math.ceil(dx + dw));
  const startY = Math.max(0, Math.floor(dy));
  const endY = Math.min(dstH, Math.ceil(dy + dh));
  if (endX <= startX || endY <= startY || dw <= 0 || dh <= 0) return;

  for (let y = startY; y < endY; y += 1) {
    const srcY = Math.min(srcH - 1, Math.max(0, Math.floor(sy + ((y - dy + 0.5) / dh) * sh)));
    for (let x = startX; x < endX; x += 1) {
      const srcX = Math.min(srcW - 1, Math.max(0, Math.floor(sx + ((x - dx + 0.5) / dw) * sw)));
      const sOff = (srcY * srcW + srcX) * 4;
      const dOff = (y * dstW + x) * 4;
      const sa = ((src[sOff + 3] ?? 255) / 255) * alpha;
      if (sa >= 0.999) {
        dst[dOff] = src[sOff] ?? 0;
        dst[dOff + 1] = src[sOff + 1] ?? 0;
        dst[dOff + 2] = src[sOff + 2] ?? 0;
        dst[dOff + 3] = 255;
      } else if (sa > 0) {
        const da = (dst[dOff + 3] ?? 0) / 255;
        const outA = sa + da * (1 - sa);
        if (outA > 0) {
          dst[dOff] = Math.round(((src[sOff] ?? 0) * sa + (dst[dOff] ?? 0) * da * (1 - sa)) / outA);
          dst[dOff + 1] = Math.round(((src[sOff + 1] ?? 0) * sa + (dst[dOff + 1] ?? 0) * da * (1 - sa)) / outA);
          dst[dOff + 2] = Math.round(((src[sOff + 2] ?? 0) * sa + (dst[dOff + 2] ?? 0) * da * (1 - sa)) / outA);
          dst[dOff + 3] = Math.round(outA * 255);
        }
      }
    }
  }
}

type Matrix6 = [number, number, number, number, number, number];

class SvgDOMMatrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;

  constructor(
    init:
      | readonly number[]
      | { readonly a?: number; readonly b?: number; readonly c?: number; readonly d?: number; readonly e?: number; readonly f?: number } = [
      1, 0, 0, 1, 0, 0,
    ],
  ) {
    if (Array.isArray(init)) {
      this.a = init[0] ?? 1;
      this.b = init[1] ?? 0;
      this.c = init[2] ?? 0;
      this.d = init[3] ?? 1;
      this.e = init[4] ?? 0;
      this.f = init[5] ?? 0;
    } else if (init && typeof init === "object") {
      const m = init as {
        readonly a?: number;
        readonly b?: number;
        readonly c?: number;
        readonly d?: number;
        readonly e?: number;
        readonly f?: number;
      };
      this.a = m.a ?? 1;
      this.b = m.b ?? 0;
      this.c = m.c ?? 0;
      this.d = m.d ?? 1;
      this.e = m.e ?? 0;
      this.f = m.f ?? 0;
    } else {
      this.a = 1;
      this.b = 0;
      this.c = 0;
      this.d = 1;
      this.e = 0;
      this.f = 0;
    }
  }

  multiply(other: { a?: number; b?: number; c?: number; d?: number; e?: number; f?: number }): SvgDOMMatrix {
    return new SvgDOMMatrix(
      mulMatrix(
        [this.a, this.b, this.c, this.d, this.e, this.f],
        [other.a ?? 1, other.b ?? 0, other.c ?? 0, other.d ?? 1, other.e ?? 0, other.f ?? 0],
      ),
    );
  }

  translateSelf(tx = 0, ty = 0): this {
    const m = mulMatrix([this.a, this.b, this.c, this.d, this.e, this.f], [1, 0, 0, 1, tx, ty]);
    [this.a, this.b, this.c, this.d, this.e, this.f] = m;
    return this;
  }

  translate(tx = 0, ty = 0): SvgDOMMatrix {
    return new SvgDOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).translateSelf(tx, ty);
  }

  scaleSelf(sx = 1, sy = sx): this {
    const m = mulMatrix([this.a, this.b, this.c, this.d, this.e, this.f], [sx, 0, 0, sy, 0, 0]);
    [this.a, this.b, this.c, this.d, this.e, this.f] = m;
    return this;
  }

  scale(sx = 1, sy = sx): SvgDOMMatrix {
    return new SvgDOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).scaleSelf(sx, sy);
  }

  invertSelf(): this {
    const { a, b, c, d, e, f } = this;
    const det = a * d - b * c;
    if (det === 0) {
      this.a = Number.NaN;
      this.b = Number.NaN;
      this.c = Number.NaN;
      this.d = Number.NaN;
      this.e = Number.NaN;
      this.f = Number.NaN;
      return this;
    }
    this.a = d / det;
    this.b = -b / det;
    this.c = -c / det;
    this.d = a / det;
    this.e = (c * f - d * e) / det;
    this.f = (b * e - a * f) / det;
    return this;
  }

  inverse(): SvgDOMMatrix {
    return new SvgDOMMatrix([this.a, this.b, this.c, this.d, this.e, this.f]).invertSelf();
  }
}

function mulMatrix(a: Matrix6, b: Matrix6): Matrix6 {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

class SvgPath2D {
  segments: string[] = [];
  private lastX = 0;
  private lastY = 0;

  constructor(path?: SvgPath2D | string) {
    if (typeof path === "string") {
      this.segments.push(path);
    } else if (path instanceof SvgPath2D) {
      this.segments.push(...path.segments);
      this.lastX = path.lastX;
      this.lastY = path.lastY;
    }
  }

  moveTo(x: number, y: number): void {
    this.lastX = x;
    this.lastY = y;
    this.segments.push(`M${fmtNum(x)} ${fmtNum(y)}`);
  }

  lineTo(x: number, y: number): void {
    this.lastX = x;
    this.lastY = y;
    this.segments.push(`L${fmtNum(x)} ${fmtNum(y)}`);
  }

  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    this.lastX = x;
    this.lastY = y;
    this.segments.push(`C${fmtNum(cp1x)} ${fmtNum(cp1y)} ${fmtNum(cp2x)} ${fmtNum(cp2y)} ${fmtNum(x)} ${fmtNum(y)}`);
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.lastX = x;
    this.lastY = y;
    this.segments.push(`Q${fmtNum(cpx)} ${fmtNum(cpy)} ${fmtNum(x)} ${fmtNum(y)}`);
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.lastX = x;
    this.lastY = y;
    this.segments.push(
      `M${fmtNum(x)} ${fmtNum(y)}L${fmtNum(x + w)} ${fmtNum(y)}L${fmtNum(x + w)} ${fmtNum(y + h)}L${fmtNum(x)} ${fmtNum(y + h)}Z`,
    );
  }

  arc(x: number, y: number, r: number, startAngle: number, endAngle: number, counterclockwise = false): void {
    if (r <= 0) return;
    let delta = endAngle - startAngle;
    if (!counterclockwise && delta >= Math.PI * 2) {
      delta = Math.PI * 2;
    } else if (counterclockwise && delta <= -Math.PI * 2) {
      delta = -Math.PI * 2;
    }
    const sx = x + r * Math.cos(startAngle);
    const sy = y + r * Math.sin(startAngle);
    if (this.segments.length === 0) this.moveTo(sx, sy);
    else this.lineTo(sx, sy);

    if (Math.abs(delta) >= Math.PI * 2 - 1e-6) {
      const mx = x + r * Math.cos(startAngle + Math.PI);
      const my = y + r * Math.sin(startAngle + Math.PI);
      const sweep = counterclockwise ? 0 : 1;
      this.segments.push(`A${fmtNum(r)} ${fmtNum(r)} 0 0 ${sweep} ${fmtNum(mx)} ${fmtNum(my)}`);
      this.segments.push(`A${fmtNum(r)} ${fmtNum(r)} 0 0 ${sweep} ${fmtNum(sx)} ${fmtNum(sy)}`);
      this.lastX = sx;
      this.lastY = sy;
      return;
    }

    const ex = x + r * Math.cos(endAngle);
    const ey = y + r * Math.sin(endAngle);
    const normDelta = counterclockwise
      ? ((startAngle - endAngle) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2)
      : ((endAngle - startAngle) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    const largeArc = normDelta > Math.PI ? 1 : 0;
    const sweep = counterclockwise ? 0 : 1;
    this.segments.push(`A${fmtNum(r)} ${fmtNum(r)} 0 ${largeArc} ${sweep} ${fmtNum(ex)} ${fmtNum(ey)}`);
    this.lastX = ex;
    this.lastY = ey;
  }

  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    if (rx <= 0 || ry <= 0) return;
    const cosR = Math.cos(rotation);
    const sinR = Math.sin(rotation);
    const pt = (ang: number): [number, number] => {
      const px = rx * Math.cos(ang);
      const py = ry * Math.sin(ang);
      return [x + px * cosR - py * sinR, y + px * sinR + py * cosR];
    };
    const [sx, sy] = pt(startAngle);
    if (this.segments.length === 0) this.moveTo(sx, sy);
    else this.lineTo(sx, sy);
    const deg = (rotation * 180) / Math.PI;
    const sweep = counterclockwise ? 0 : 1;
    if (Math.abs(endAngle - startAngle) >= Math.PI * 2 - 1e-6) {
      const [mx, my] = pt(startAngle + Math.PI);
      this.segments.push(`A${fmtNum(rx)} ${fmtNum(ry)} ${fmtNum(deg)} 0 ${sweep} ${fmtNum(mx)} ${fmtNum(my)}`);
      this.segments.push(`A${fmtNum(rx)} ${fmtNum(ry)} ${fmtNum(deg)} 0 ${sweep} ${fmtNum(sx)} ${fmtNum(sy)}`);
      this.lastX = sx;
      this.lastY = sy;
      return;
    }
    const [ex, ey] = pt(endAngle);
    const normDelta = counterclockwise
      ? ((startAngle - endAngle) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2)
      : ((endAngle - startAngle) % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);
    const largeArc = normDelta > Math.PI ? 1 : 0;
    this.segments.push(`A${fmtNum(rx)} ${fmtNum(ry)} ${fmtNum(deg)} ${largeArc} ${sweep} ${fmtNum(ex)} ${fmtNum(ey)}`);
    this.lastX = ex;
    this.lastY = ey;
  }

  closePath(): void {
    this.segments.push("Z");
  }

  addPath(path: SvgPath2D, _transform?: unknown): void {
    if (path instanceof SvgPath2D) {
      this.segments.push(...path.segments);
    }
  }

  toData(): string {
    return this.segments.join("");
  }
}

function ensurePdfDomPolyfills(): void {
  const g = globalThis as Record<string, unknown>;
  if (typeof g.Path2D === "undefined") {
    g.Path2D = SvgPath2D;
  }
  const existingDomMatrix = g.DOMMatrix as { prototype?: { translate?: unknown; multiply?: unknown } } | undefined;
  if (
    typeof existingDomMatrix === "undefined" ||
    typeof existingDomMatrix.prototype?.translate !== "function" ||
    typeof existingDomMatrix.prototype?.multiply !== "function"
  ) {
    g.DOMMatrix = SvgDOMMatrix;
  }
}

type ContextState = {
  matrix: Matrix6;
  globalAlpha: number;
  fillStyle: string | SvgGradient | SvgPattern;
  strokeStyle: string | SvgGradient | SvgPattern;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  miterLimit: number;
  lineDash: number[];
  lineDashOffset: number;
  font: string;
  textAlign: string;
  textBaseline: string;
  clipIds: string[];
};

class SvgGradient {
  readonly id: string;
  readonly kind: "linear" | "radial";
  readonly coords: number[];
  readonly stops: Array<{ offset: number; color: string }> = [];

  constructor(id: string, kind: "linear" | "radial", coords: number[]) {
    this.id = id;
    this.kind = kind;
    this.coords = coords;
  }

  addColorStop(offset: number, color: string): void {
    this.stops.push({ offset, color });
  }
}

class SvgPattern {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly defs: readonly string[];
  readonly content: string;
  readonly repetition: string;
  matrix: Matrix6 = [1, 0, 0, 1, 0, 0];

  constructor(id: string, source: SvgCanvas, repetition: string) {
    this.id = id;
    this.width = Math.max(1, source.width);
    this.height = Math.max(1, source.height);
    this.defs = [...source.defs];
    this.repetition = repetition;
    const parts: string[] = [];
    if (source.rgba && source.width > 0 && source.height > 0) {
      const pngBytes = encodeRgbaAsPngSync(source.rgba, source.width, source.height);
      const dataUri = `data:image/png;base64,${pngBytes.toString("base64")}`;
      parts.push(
        `<image href="${dataUri}" x="0" y="0" width="${fmtNum(source.width)}" height="${fmtNum(source.height)}" preserveAspectRatio="none"/>`,
      );
    }
    if (source.elements.length > 0) {
      parts.push(...source.elements);
    }
    this.content = parts.join("");
  }

  setTransform(matrix: { a?: number; b?: number; c?: number; d?: number; e?: number; f?: number }): void {
    this.matrix = [matrix.a ?? 1, matrix.b ?? 0, matrix.c ?? 0, matrix.d ?? 1, matrix.e ?? 0, matrix.f ?? 0];
  }
}

type SvgContext2DState = ContextState;

class SvgContext2D {
  readonly canvas: SvgCanvas;
  private state: SvgContext2DState;
  private readonly stack: SvgContext2DState[] = [];
  private path = new SvgPath2D();
  globalCompositeOperation = "source-over";
  imageSmoothingEnabled = true;

  constructor(canvas: SvgCanvas) {
    this.canvas = canvas;
    this.state = {
      matrix: [1, 0, 0, 1, 0, 0],
      globalAlpha: 1,
      fillStyle: "#000000",
      strokeStyle: "#000000",
      lineWidth: 1,
      lineCap: "butt",
      lineJoin: "miter",
      miterLimit: 10,
      lineDash: [],
      lineDashOffset: 0,
      font: "10px sans-serif",
      textAlign: "start",
      textBaseline: "alphabetic",
      clipIds: [],
    };
  }

  get globalAlpha(): number {
    return this.state.globalAlpha;
  }
  set globalAlpha(v: number) {
    this.state.globalAlpha = v;
  }
  get fillStyle(): string | SvgGradient | SvgPattern {
    return this.state.fillStyle;
  }
  set fillStyle(v: string | SvgGradient | SvgPattern) {
    this.state.fillStyle = v;
  }
  get strokeStyle(): string | SvgGradient | SvgPattern {
    return this.state.strokeStyle;
  }
  set strokeStyle(v: string | SvgGradient | SvgPattern) {
    this.state.strokeStyle = v;
  }
  get lineWidth(): number {
    return this.state.lineWidth;
  }
  set lineWidth(v: number) {
    this.state.lineWidth = v;
  }
  get lineCap(): string {
    return this.state.lineCap;
  }
  set lineCap(v: string) {
    this.state.lineCap = v;
  }
  get lineJoin(): string {
    return this.state.lineJoin;
  }
  set lineJoin(v: string) {
    this.state.lineJoin = v;
  }
  get miterLimit(): number {
    return this.state.miterLimit;
  }
  set miterLimit(v: number) {
    this.state.miterLimit = v;
  }
  get lineDashOffset(): number {
    return this.state.lineDashOffset;
  }
  set lineDashOffset(v: number) {
    this.state.lineDashOffset = v;
  }
  get font(): string {
    return this.state.font;
  }
  set font(v: string) {
    this.state.font = v;
  }
  get textAlign(): string {
    return this.state.textAlign;
  }
  set textAlign(v: string) {
    this.state.textAlign = v;
  }
  get textBaseline(): string {
    return this.state.textBaseline;
  }
  set textBaseline(v: string) {
    this.state.textBaseline = v;
  }

  save(): void {
    this.stack.push({
      matrix: [...this.state.matrix] as Matrix6,
      globalAlpha: this.state.globalAlpha,
      fillStyle: this.state.fillStyle,
      strokeStyle: this.state.strokeStyle,
      lineWidth: this.state.lineWidth,
      lineCap: this.state.lineCap,
      lineJoin: this.state.lineJoin,
      miterLimit: this.state.miterLimit,
      lineDash: [...this.state.lineDash],
      lineDashOffset: this.state.lineDashOffset,
      font: this.state.font,
      textAlign: this.state.textAlign,
      textBaseline: this.state.textBaseline,
      clipIds: [...this.state.clipIds],
    });
  }

  restore(): void {
    const prev = this.stack.pop();
    if (prev) this.state = prev;
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.state.matrix = mulMatrix(this.state.matrix, [a, b, c, d, e, f]);
  }

  setTransform(a: number | { a: number; b: number; c: number; d: number; e: number; f: number }, b?: number, c?: number, d?: number, e?: number, f?: number): void {
    if (typeof a === "object" && a !== null) {
      this.state.matrix = [a.a, a.b, a.c, a.d, a.e, a.f];
    } else {
      this.state.matrix = [a, b ?? 0, c ?? 0, d ?? 1, e ?? 0, f ?? 0];
    }
  }

  resetTransform(): void {
    this.state.matrix = [1, 0, 0, 1, 0, 0];
  }

  getTransform(): SvgDOMMatrix {
    return new SvgDOMMatrix(this.state.matrix);
  }

  translate(x: number, y: number): void {
    this.transform(1, 0, 0, 1, x, y);
  }

  scale(x: number, y: number): void {
    this.transform(x, 0, 0, y, 0, 0);
  }

  rotate(angle: number): void {
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    this.transform(cos, sin, -sin, cos, 0, 0);
  }

  setLineDash(segments: number[]): void {
    this.state.lineDash = [...segments];
  }

  getLineDash(): number[] {
    return [...this.state.lineDash];
  }

  beginPath(): void {
    this.path = new SvgPath2D();
  }

  moveTo(x: number, y: number): void {
    this.path.moveTo(x, y);
  }

  lineTo(x: number, y: number): void {
    this.path.lineTo(x, y);
  }

  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void {
    this.path.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.path.quadraticCurveTo(cpx, cpy, x, y);
  }

  rect(x: number, y: number, w: number, h: number): void {
    this.path.rect(x, y, w, h);
  }

  arc(x: number, y: number, r: number, startAngle: number, endAngle: number, counterclockwise = false): void {
    this.path.arc(x, y, r, startAngle, endAngle, counterclockwise);
  }

  ellipse(
    x: number,
    y: number,
    rx: number,
    ry: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    this.path.ellipse(x, y, rx, ry, rotation, startAngle, endAngle, counterclockwise);
  }

  closePath(): void {
    this.path.closePath();
  }

  private resolvePaint(style: string | SvgGradient | SvgPattern): string {
    if (typeof style === "string") return style;
    if (style instanceof SvgGradient) {
      this.canvas.defs.push(this.serializeGradient(style));
      return `url(#${style.id})`;
    }
    if (style.content) {
      if (style.defs.length > 0) {
        this.canvas.defs.push(...style.defs);
      }
      this.canvas.defs.push(
        `<pattern id="${style.id}" patternUnits="userSpaceOnUse" width="${fmtNum(style.width)}" height="${fmtNum(style.height)}" patternTransform="matrix(${style.matrix.map(fmtNum).join(" ")})">${style.content}</pattern>`,
      );
      return `url(#${style.id})`;
    }
    return "none";
  }

  private serializeGradient(g: SvgGradient): string {
    const stops = g.stops
      .map((s) => `<stop offset="${fmtNum(s.offset * 100)}%" stop-color="${escapeXml(s.color)}"/>`)
      .join("");
    if (g.kind === "linear") {
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = g.coords;
      return `<linearGradient id="${g.id}" gradientUnits="userSpaceOnUse" x1="${fmtNum(x1)}" y1="${fmtNum(y1)}" x2="${fmtNum(x2)}" y2="${fmtNum(y2)}">${stops}</linearGradient>`;
    }
    const [x0 = 0, y0 = 0, _r0 = 0, x1 = 0, y1 = 0, r1 = 1] = g.coords;
    return `<radialGradient id="${g.id}" gradientUnits="userSpaceOnUse" fx="${fmtNum(x0)}" fy="${fmtNum(y0)}" cx="${fmtNum(x1)}" cy="${fmtNum(y1)}" r="${fmtNum(r1)}">${stops}</radialGradient>`;
  }

  private wrapClipAndTransform(element: string): string {
    const m = this.state.matrix;
    const isIdentity = m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
    let out = isIdentity
      ? element
      : `<g transform="matrix(${m.map(fmtNum).join(" ")})">${element}</g>`;
    for (let i = this.state.clipIds.length - 1; i >= 0; i -= 1) {
      out = `<g clip-path="url(#${this.state.clipIds[i]})">${out}</g>`;
    }
    return out;
  }

  clip(pathOrRule?: SvgPath2D | string, ruleArg?: string): void {
    const targetPath = pathOrRule instanceof SvgPath2D ? pathOrRule : this.path;
    const d = targetPath.toData();
    if (!d) return;
    const rule = typeof pathOrRule === "string" ? pathOrRule : (ruleArg ?? "nonzero");
    const id = this.canvas.nextId("clip");
    const m = this.state.matrix;
    const clipRule = rule === "evenodd" ? ` clip-rule="evenodd"` : "";
    this.canvas.defs.push(
      `<clipPath id="${id}"><path d="${d}"${clipRule} transform="matrix(${m.map(fmtNum).join(" ")})"/></clipPath>`,
    );
    this.state.clipIds.push(id);
  }

  fill(pathOrRule?: SvgPath2D | string, ruleArg?: string): void {
    const targetPath = pathOrRule instanceof SvgPath2D ? pathOrRule : this.path;
    const d = targetPath.toData();
    if (!d) return;
    const rule = typeof pathOrRule === "string" ? pathOrRule : (ruleArg ?? "nonzero");
    const fillRule = rule === "evenodd" ? ` fill-rule="evenodd"` : "";
    const paint = this.resolvePaint(this.state.fillStyle);
    const opacity = this.state.globalAlpha < 1 ? ` fill-opacity="${fmtNum(this.state.globalAlpha)}"` : "";
    this.canvas.elements.push(
      this.wrapClipAndTransform(`<path d="${d}" fill="${escapeXml(paint)}"${fillRule}${opacity} stroke="none"/>`),
    );
  }

  stroke(pathArg?: SvgPath2D): void {
    const targetPath = pathArg ?? this.path;
    const d = targetPath.toData();
    if (!d) return;
    const paint = this.resolvePaint(this.state.strokeStyle);
    const opacity = this.state.globalAlpha < 1 ? ` stroke-opacity="${fmtNum(this.state.globalAlpha)}"` : "";
    const dash =
      this.state.lineDash.length > 0
        ? ` stroke-dasharray="${this.state.lineDash.map(fmtNum).join(",")}" stroke-dashoffset="${fmtNum(this.state.lineDashOffset)}"`
        : "";
    this.canvas.elements.push(
      this.wrapClipAndTransform(
        `<path d="${d}" fill="none" stroke="${escapeXml(paint)}" stroke-width="${fmtNum(this.state.lineWidth)}" stroke-linecap="${this.state.lineCap}" stroke-linejoin="${this.state.lineJoin}" stroke-miterlimit="${fmtNum(this.state.miterLimit)}"${dash}${opacity}/>`,
      ),
    );
  }

  fillRect(x: number, y: number, w: number, h: number): void {
    const paint = this.resolvePaint(this.state.fillStyle);
    const opacity = this.state.globalAlpha < 1 ? ` fill-opacity="${fmtNum(this.state.globalAlpha)}"` : "";
    this.canvas.elements.push(
      this.wrapClipAndTransform(
        `<rect x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(w)}" height="${fmtNum(h)}" fill="${escapeXml(paint)}"${opacity}/>`,
      ),
    );
  }

  strokeRect(x: number, y: number, w: number, h: number): void {
    const paint = this.resolvePaint(this.state.strokeStyle);
    const opacity = this.state.globalAlpha < 1 ? ` stroke-opacity="${fmtNum(this.state.globalAlpha)}"` : "";
    this.canvas.elements.push(
      this.wrapClipAndTransform(
        `<rect x="${fmtNum(x)}" y="${fmtNum(y)}" width="${fmtNum(w)}" height="${fmtNum(h)}" fill="none" stroke="${escapeXml(paint)}" stroke-width="${fmtNum(this.state.lineWidth)}"${opacity}/>`,
      ),
    );
  }

  clearRect(_x: number, _y: number, _w: number, _h: number): void {
    if (this.canvas.rgba) {
      this.canvas.rgba.fill(0);
    }
  }

  fillText(text: string, x: number, y: number): void {
    if (!text) return;
    const paint = this.resolvePaint(this.state.fillStyle);
    const fontMatch = /(\d+(?:\.\d+)?)px/.exec(this.state.font);
    const fontSize = fontMatch ? fontMatch[1]! : "10";
    const opacity = this.state.globalAlpha < 1 ? ` fill-opacity="${fmtNum(this.state.globalAlpha)}"` : "";
    this.canvas.elements.push(
      this.wrapClipAndTransform(
        `<text x="${fmtNum(x)}" y="${fmtNum(y)}" font-size="${fontSize}px" font-family="sans-serif" fill="${escapeXml(paint)}"${opacity}>${escapeXml(text)}</text>`,
      ),
    );
  }

  strokeText(text: string, x: number, y: number): void {
    if (!text) return;
    const paint = this.resolvePaint(this.state.strokeStyle);
    const fontMatch = /(\d+(?:\.\d+)?)px/.exec(this.state.font);
    const fontSize = fontMatch ? fontMatch[1]! : "10";
    this.canvas.elements.push(
      this.wrapClipAndTransform(
        `<text x="${fmtNum(x)}" y="${fmtNum(y)}" font-size="${fontSize}px" font-family="sans-serif" fill="none" stroke="${escapeXml(paint)}" stroke-width="${fmtNum(this.state.lineWidth)}">${escapeXml(text)}</text>`,
      ),
    );
  }

  measureText(text: string): { width: number } {
    const fontMatch = /(\d+(?:\.\d+)?)px/.exec(this.state.font);
    const fontSize = fontMatch ? Number(fontMatch[1]) : 10;
    return { width: text.length * fontSize * 0.55 };
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): SvgGradient {
    return new SvgGradient(this.canvas.nextId("lg"), "linear", [x0, y0, x1, y1]);
  }

  createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): SvgGradient {
    return new SvgGradient(this.canvas.nextId("rg"), "radial", [x0, y0, r0, x1, y1, r1]);
  }

  createPattern(image: SvgCanvas, repetition = "repeat"): SvgPattern {
    return new SvgPattern(this.canvas.nextId("pat"), image, repetition);
  }

  createImageData(w: number, h: number): { width: number; height: number; data: Uint8ClampedArray } {
    const iw = Math.max(1, Math.round(w));
    const ih = Math.max(1, Math.round(h));
    return { width: iw, height: ih, data: new Uint8ClampedArray(iw * ih * 4) };
  }

  getImageData(sx: number, sy: number, sw: number, sh: number): { width: number; height: number; data: Uint8ClampedArray } {
    const iw = Math.max(1, Math.round(sw));
    const ih = Math.max(1, Math.round(sh));
    const out = new Uint8ClampedArray(iw * ih * 4);
    if (!this.canvas.rgba) return { width: iw, height: ih, data: out };
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    const rx0 = Math.round(sx);
    const ry0 = Math.round(sy);
    for (let y = 0; y < ih; y += 1) {
      const srcY = ry0 + y;
      if (srcY < 0 || srcY >= ch) continue;
      for (let x = 0; x < iw; x += 1) {
        const srcX = rx0 + x;
        if (srcX < 0 || srcX >= cw) continue;
        const sOff = (srcY * cw + srcX) * 4;
        const dOff = (y * iw + x) * 4;
        out[dOff] = this.canvas.rgba[sOff] ?? 0;
        out[dOff + 1] = this.canvas.rgba[sOff + 1] ?? 0;
        out[dOff + 2] = this.canvas.rgba[sOff + 2] ?? 0;
        out[dOff + 3] = this.canvas.rgba[sOff + 3] ?? 0;
      }
    }
    return { width: iw, height: ih, data: out };
  }

  putImageData(imageData: { width: number; height: number; data: Uint8Array | Uint8ClampedArray }, dx: number, dy: number): void {
    const cw = Math.max(1, Math.round(this.canvas.width));
    const ch = Math.max(1, Math.round(this.canvas.height));
    if (!this.canvas.rgba || this.canvas.rgba.length !== cw * ch * 4) {
      this.canvas.rgba = new Uint8Array(cw * ch * 4);
    }
    const iw = imageData.width;
    const ih = imageData.height;
    const ox = Math.round(dx);
    const oy = Math.round(dy);
    for (let y = 0; y < ih; y += 1) {
      const dstY = oy + y;
      if (dstY < 0 || dstY >= ch) continue;
      for (let x = 0; x < iw; x += 1) {
        const dstX = ox + x;
        if (dstX < 0 || dstX >= cw) continue;
        const sOff = (y * iw + x) * 4;
        const dOff = (dstY * cw + dstX) * 4;
        this.canvas.rgba[dOff] = imageData.data[sOff] ?? 0;
        this.canvas.rgba[dOff + 1] = imageData.data[sOff + 1] ?? 0;
        this.canvas.rgba[dOff + 2] = imageData.data[sOff + 2] ?? 0;
        this.canvas.rgba[dOff + 3] = imageData.data[sOff + 3] ?? 0;
      }
    }
  }

  drawImage(image: SvgCanvas, ...args: number[]): void {
    if (!image) return;
    let sx = 0;
    let sy = 0;
    let sw = image.width;
    let sh = image.height;
    let dx = 0;
    let dy = 0;
    let dw = image.width;
    let dh = image.height;

    if (args.length === 2) {
      dx = args[0] ?? 0;
      dy = args[1] ?? 0;
    } else if (args.length === 4) {
      dx = args[0] ?? 0;
      dy = args[1] ?? 0;
      dw = args[2] ?? image.width;
      dh = args[3] ?? image.height;
    } else if (args.length >= 8) {
      sx = args[0] ?? 0;
      sy = args[1] ?? 0;
      sw = args[2] ?? image.width;
      sh = args[3] ?? image.height;
      dx = args[4] ?? 0;
      dy = args[5] ?? 0;
      dw = args[6] ?? sw;
      dh = args[7] ?? sh;
    }

    if (image.rgba && image.width > 0 && image.height > 0) {
      if (this.canvas.isSubCanvas) {
        const cw = Math.max(1, Math.round(this.canvas.width));
        const ch = Math.max(1, Math.round(this.canvas.height));
        if (!this.canvas.rgba || this.canvas.rgba.length !== cw * ch * 4) {
          this.canvas.rgba = new Uint8Array(cw * ch * 4);
        }
        const m = this.state.matrix;
        const mappedDx = m[0] * dx + m[2] * dy + m[4];
        const mappedDy = m[1] * dx + m[3] * dy + m[5];
        const mappedDw = dw * Math.hypot(m[0], m[1]);
        const mappedDh = dh * Math.hypot(m[2], m[3]);
        resampleRgba(
          image.rgba,
          image.width,
          image.height,
          sx,
          sy,
          sw,
          sh,
          this.canvas.rgba,
          cw,
          ch,
          mappedDx,
          mappedDy,
          mappedDw,
          mappedDh,
          this.state.globalAlpha,
        );
        return;
      }

      const cropX = Math.max(0, Math.floor(sx));
      const cropY = Math.max(0, Math.floor(sy));
      const cropW = Math.min(image.width - cropX, Math.max(1, Math.round(sw)));
      const cropH = Math.min(image.height - cropY, Math.max(1, Math.round(sh)));
      let pixelSlice: Uint8Array;
      if (cropX === 0 && cropY === 0 && cropW === image.width && cropH === image.height) {
        pixelSlice = image.rgba;
      } else {
        pixelSlice = new Uint8Array(cropW * cropH * 4);
        for (let row = 0; row < cropH; row += 1) {
          const srcStart = ((cropY + row) * image.width + cropX) * 4;
          pixelSlice.set(image.rgba.subarray(srcStart, srcStart + cropW * 4), row * cropW * 4);
        }
      }
      const pngBytes = encodeRgbaAsPngSync(pixelSlice, cropW, cropH);
      const dataUri = `data:image/png;base64,${pngBytes.toString("base64")}`;
      const opacity = this.state.globalAlpha < 1 ? ` opacity="${fmtNum(this.state.globalAlpha)}"` : "";
      this.canvas.elements.push(
        this.wrapClipAndTransform(
          `<image href="${dataUri}" x="${fmtNum(dx)}" y="${fmtNum(dy)}" width="${fmtNum(dw)}" height="${fmtNum(dh)}" preserveAspectRatio="none"${opacity}/>`,
        ),
      );
      return;
    }

    if (image.elements.length > 0) {
      const sxRatio = dw / Math.max(1, image.width);
      const syRatio = dh / Math.max(1, image.height);
      this.canvas.defs.push(...image.defs);
      this.canvas.elements.push(
        this.wrapClipAndTransform(
          `<g transform="translate(${fmtNum(dx)} ${fmtNum(dy)}) scale(${fmtNum(sxRatio)} ${fmtNum(syRatio)})">${image.elements.join("")}</g>`,
        ),
      );
    }
  }
}

let nextSvgIdSeq = 0;

class SvgCanvas {
  width: number;
  height: number;
  readonly isSubCanvas: boolean;
  rgba: Uint8Array | null = null;
  readonly defs: string[] = [];
  readonly elements: string[] = [];
  private ctx: SvgContext2D | null = null;

  constructor(width: number, height: number, isSubCanvas = true) {
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));
    this.isSubCanvas = isSubCanvas;
  }

  nextId(prefix: string): string {
    nextSvgIdSeq += 1;
    return `${prefix}_${nextSvgIdSeq}`;
  }

  getContext(kind: string): SvgContext2D | null {
    if (kind !== "2d") return null;
    if (!this.ctx) this.ctx = new SvgContext2D(this);
    return this.ctx;
  }

  toSvgString(): string {
    const defsBlock = this.defs.length > 0 ? `<defs>${this.defs.join("")}</defs>` : "";
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${this.width}" height="${this.height}" viewBox="0 0 ${this.width} ${this.height}">${defsBlock}<rect width="100%" height="100%" fill="#ffffff"/>${this.elements.join("")}</svg>`;
  }
}

class SvgCanvasFactory {
  constructor(_options?: Record<string, unknown>) {}

  create(width: number, height: number): { canvas: SvgCanvas; context: SvgContext2D } {
    const canvas = new SvgCanvas(width, height, true);
    return { canvas, context: canvas.getContext("2d")! };
  }

  createMain(width: number, height: number): { canvas: SvgCanvas; context: SvgContext2D } {
    const canvas = new SvgCanvas(width, height, false);
    return { canvas, context: canvas.getContext("2d")! };
  }

  reset(canvasAndContext: { canvas: SvgCanvas; context: SvgContext2D }, width: number, height: number): void {
    canvasAndContext.canvas.width = Math.max(1, Math.round(width));
    canvasAndContext.canvas.height = Math.max(1, Math.round(height));
    canvasAndContext.canvas.rgba = null;
    canvasAndContext.canvas.defs.length = 0;
    canvasAndContext.canvas.elements.length = 0;
  }

  destroy(canvasAndContext: { canvas: SvgCanvas }): void {
    canvasAndContext.canvas.rgba = null;
    canvasAndContext.canvas.defs.length = 0;
    canvasAndContext.canvas.elements.length = 0;
  }
}

async function openRenderPdfProxy(input: BinaryInput) {
  ensurePdfDomPolyfills();
  registerImageDecoders();
  const bytes = toOwnedPdfBytes(input);
  PdfFormatError.invariant(bytes.byteLength > 0, "PDF_PARSE_ERROR", "Файл PDF пуст.");
  const canvasFactory = new SvgCanvasFactory();
  try {
    const proxy = await getUnpdfDocumentProxy(bytes, {
      disableFontFace: true,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
      CanvasFactory: SvgCanvasFactory,
    } as Record<string, unknown>);
    return { proxy, canvasFactory };
  } catch (error) {
    const isEnc =
      (typeof error === "object" && error !== null && "name" in error && error.name === "PasswordException") ||
      /password|encrypt/i.test(error instanceof Error ? error.message : String(error));
    if (isEnc) {
      throw new PdfFormatError("PDF_ENCRYPTED", "PDF защищён паролем.", { cause: error });
    }
    throw new PdfFormatError(
      "PDF_PARSE_ERROR",
      `Не удалось разобрать PDF для рендера: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

async function encodeSharpOutput(
  pipeline: Sharp,
  format: PdfRenderFormat,
  quality?: number,
): Promise<{ readonly buffer: Buffer; readonly mime: "image/png" | "image/webp"; readonly width: number; readonly height: number }> {
  const formatted =
    format === "webp"
      ? pipeline.webp({ quality: quality ?? 85 })
      : pipeline.png();
  const { data, info } = await formatted.toBuffer({ resolveWithObject: true });
  return {
    buffer: data,
    mime: format === "webp" ? "image/webp" : "image/png",
    width: info.width,
    height: info.height,
  };
}

/**
 * Renders a single PDF page to PNG or WebP in pure Node.js (`unpdf` `SvgCanvasFactory` + `sharp`).
 * Default DPI is 150 (clamped 72..240).
 */
export async function renderPdfPageImage(
  input: BinaryInput,
  pageNumber: number,
  options: PdfRenderPageOptions = {},
): Promise<PdfRenderedPage> {
  if (options.maxDim !== undefined) {
    PdfFormatError.invariant(
      typeof options.maxDim === "number" && Number.isFinite(options.maxDim) && options.maxDim >= 1,
      "PDF_INVALID_INPUT",
      "Некорректный параметр maxDim для рендера PDF.",
    );
  }
  const dpi = clampDpi(options.dpi);
  const format = options.format ?? "png";

  if (Number.isInteger(pageNumber) && pageNumber >= 1) {
    const native = await tryRenderPdfPageNative({
      bytes: toOwnedPdfBytes(input),
      page: pageNumber,
      dpi,
      maxWidth: options.maxDim !== undefined ? Math.round(options.maxDim) : 4096,
    });
    if (native.status === "ok") {
      let pipeline =
        native.format === "png"
          ? sharp(native.png, { limitInputPixels: MAX_INPUT_PIXELS })
          : sharp(native.rgba, {
              raw: { width: native.width, height: native.height, channels: native.channels },
            });
      if (options.maxDim !== undefined) {
        const limit = Math.round(options.maxDim);
        pipeline = pipeline.resize({ width: limit, height: limit, fit: "inside", withoutEnlargement: true });
      }
      const encoded = await encodeSharpOutput(pipeline, format, options.quality);
      return {
        ...encoded,
        dpi,
        pageCount: native.pageCount,
      };
    }
    if (native.status === "error") {
      throw new PdfFormatError(
        native.code === "PDF_ENCRYPTED" ? "PDF_ENCRYPTED" : "PDF_PARSE_ERROR",
        native.error,
      );
    }
  }

  const { proxy, canvasFactory } = await openRenderPdfProxy(input);

  try {
    const pageCount = proxy.numPages;
    PdfFormatError.invariant(
      Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= pageCount,
      "PDF_PARSE_ERROR",
      `Некорректный номер страницы PDF: ${pageNumber} (всего ${pageCount}).`,
    );
    const page = await proxy.getPage(pageNumber);
    const scale = dpi / 72;
    const viewport = page.getViewport({ scale });
    const main = canvasFactory.createMain(viewport.width, viewport.height);
    await (page as unknown as { render(params: { canvasContext: unknown; canvas: unknown; viewport: unknown }): { promise: Promise<void> } }).render({
      canvasContext: main.context,
      canvas: main.canvas,
      viewport,
    }).promise;

    const svgBuffer = Buffer.from(main.canvas.toSvgString(), "utf8");
    let pipeline = sharp(svgBuffer, { limitInputPixels: MAX_INPUT_PIXELS });
    if (options.maxDim !== undefined && (main.canvas.width > options.maxDim || main.canvas.height > options.maxDim)) {
      const limit = Math.round(options.maxDim);
      pipeline = pipeline.resize({ width: limit, height: limit, fit: "inside", withoutEnlargement: true });
    }
    const encoded = await encodeSharpOutput(pipeline, format, options.quality);
    canvasFactory.destroy(main);
    page.cleanup();
    return {
      ...encoded,
      dpi,
      pageCount,
    };
  } finally {
    await (proxy as { destroy?: () => Promise<void> }).destroy?.();
  }
}

/**
 * Crops one or more PDF `(page, bbox)` regions (normalized top-left `[0..1]`) and, when spanning multiple regions,
 * stitches them vertically with a crisp dashed page-break divider.
 */
export async function cropPdfRegions(
  input: BinaryInput,
  regions: readonly Pick<FilePdfRegion, "page" | "bbox">[],
  options: PdfCropRegionsOptions = {},
): Promise<PdfCroppedRegionsResult> {
  PdfFormatError.invariant(regions.length > 0, "PDF_INVALID_INPUT", "Не указано ни одного региона PDF для кропа.");
  if (options.paddingRatio !== undefined) {
    PdfFormatError.invariant(
      typeof options.paddingRatio === "number" && Number.isFinite(options.paddingRatio) && options.paddingRatio >= 0,
      "PDF_INVALID_INPUT",
      "Некорректный параметр paddingRatio для кропа PDF.",
    );
  }
  if (options.maxWidth !== undefined) {
    PdfFormatError.invariant(
      typeof options.maxWidth === "number" && Number.isFinite(options.maxWidth) && options.maxWidth >= 1,
      "PDF_INVALID_INPUT",
      "Некорректный параметр maxWidth для кропа PDF.",
    );
  }

  const clamp01 = (n: number): number => Math.max(0, Math.min(1, n));
  const normalizedRegions: Array<{ readonly page: number; readonly bbox: [number, number, number, number] }> = [];
  for (const region of regions) {
    PdfFormatError.invariant(
      Number.isInteger(region.page) && region.page >= 1,
      "PDF_PARSE_ERROR",
      `Некорректный номер страницы PDF в регионе: ${region.page}.`,
    );
    PdfFormatError.invariant(
      Array.isArray(region.bbox) &&
        region.bbox.length === 4 &&
        region.bbox.every((v) => typeof v === "number" && Number.isFinite(v)),
      "PDF_INVALID_INPUT",
      "Некорректные координаты bbox региона PDF.",
    );
    const [b0, b1, b2, b3] = region.bbox as [number, number, number, number];
    const rawX0 = Math.min(b0, b2);
    const rawX1 = Math.max(b0, b2);
    const rawY0 = Math.min(b1, b3);
    const rawY1 = Math.max(b1, b3);
    PdfFormatError.invariant(
      rawX1 >= 0 && rawX0 <= 1 && rawY1 >= 0 && rawY0 <= 1,
      "PDF_INVALID_INPUT",
      "Координаты bbox региона PDF выходят за пределы страницы [0..1].",
    );
    normalizedRegions.push({
      page: region.page,
      bbox: [clamp01(rawX0), clamp01(rawY0), clamp01(rawX1), clamp01(rawY1)],
    });
  }

  const dpi = clampDpi(options.dpi);
  const format = options.format ?? "png";
  const paddingRatio = options.paddingRatio ?? 0.015;
  const maxWidth = options.maxWidth ?? 1600;
  const bytes = toOwnedPdfBytes(input);
  const sourceSha = options.sourceSha256 ?? sha256Hex(bytes);
  const cropHash = sha256Hex(
    JSON.stringify({ sourceSha, dpi, format, paddingRatio, maxWidth, regions: normalizedRegions }),
  );

  const nativeCrop = await tryCropPdfRegionsNative({
    bytes,
    dpi,
    paddingRatio,
    regions: normalizedRegions,
  });
  if (nativeCrop.status === "error") {
    throw new PdfFormatError(
      nativeCrop.code === "PDF_ENCRYPTED"
        ? "PDF_ENCRYPTED"
        : nativeCrop.code === "PDF_INVALID_INPUT"
          ? "PDF_INVALID_INPUT"
          : "PDF_PARSE_ERROR",
      nativeCrop.error,
    );
  }
  if (nativeCrop.status === "ok") {
    if (nativeCrop.items.length === 1) {
      let pipeline = sharp(nativeCrop.items[0]!.png, { limitInputPixels: MAX_INPUT_PIXELS });
      pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
      const encoded = await encodeSharpOutput(pipeline, format, options.quality);
      return {
        ...encoded,
        cropHash,
        pageCount: nativeCrop.pageCount,
      };
    }
    const nativeCrops: Array<{
      readonly buffer: Buffer;
      readonly width: number;
      readonly height: number;
      readonly channels: 1 | 2 | 3 | 4;
    }> = [];
    for (const item of nativeCrop.items) {
      const pipeline = sharp(item.png, { limitInputPixels: MAX_INPUT_PIXELS }).resize({
        width: maxWidth,
        withoutEnlargement: true,
      });
      const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
      nativeCrops.push({ buffer: data, width: info.width, height: info.height, channels: info.channels });
    }
    const dividerHeight = 14;
    const totalWidth = Math.max(...nativeCrops.map((c) => c.width));
    const totalHeight = nativeCrops.reduce((sum, c) => sum + c.height, 0) + dividerHeight * (nativeCrops.length - 1);
    const dividerSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${dividerHeight}"><rect width="100%" height="100%" fill="#f1f5f9"/><line x1="8" y1="${dividerHeight / 2}" x2="${Math.max(16, totalWidth - 8)}" y2="${dividerHeight / 2}" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="6 4"/></svg>`,
      "utf8",
    );
    const composites: OverlayOptions[] = [];
    let offsetY = 0;
    for (let i = 0; i < nativeCrops.length; i += 1) {
      if (i > 0) {
        composites.push({ input: dividerSvg, left: 0, top: offsetY });
        offsetY += dividerHeight;
      }
      const crop = nativeCrops[i]!;
      composites.push({
        input: crop.buffer,
        raw: { width: crop.width, height: crop.height, channels: crop.channels },
        left: 0,
        top: offsetY,
      });
      offsetY += crop.height;
    }
    const stitched = sharp({
      create: {
        width: totalWidth,
        height: totalHeight,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    }).composite(composites);
    const encoded = await encodeSharpOutput(stitched, format, options.quality);
    return {
      ...encoded,
      cropHash,
      pageCount: nativeCrop.pageCount,
    };
  }

  const { proxy, canvasFactory } = await openRenderPdfProxy(bytes);
  const pageBufferCache = new Map<
    number,
    { readonly buffer: Buffer; readonly width: number; readonly height: number; readonly channels: 1 | 2 | 3 | 4 }
  >();
  let pageCount = 0;

  try {
    pageCount = proxy.numPages;
    const scale = dpi / 72;
    for (const region of normalizedRegions) {
      PdfFormatError.invariant(
        region.page >= 1 && region.page <= pageCount,
        "PDF_PARSE_ERROR",
        `Некорректный номер страницы PDF в регионе: ${region.page} (всего ${pageCount}).`,
      );
      if (pageBufferCache.has(region.page)) continue;
      const page = await proxy.getPage(region.page);
      const viewport = page.getViewport({ scale });
      const main = canvasFactory.createMain(viewport.width, viewport.height);
      await (page as unknown as { render(params: { canvasContext: unknown; canvas: unknown; viewport: unknown }): { promise: Promise<void> } }).render({
        canvasContext: main.context,
        canvas: main.canvas,
        viewport,
      }).promise;
      const svgBuffer = Buffer.from(main.canvas.toSvgString(), "utf8");
      const { data, info } = await sharp(svgBuffer, { limitInputPixels: MAX_INPUT_PIXELS })
        .raw()
        .toBuffer({ resolveWithObject: true });
      pageBufferCache.set(region.page, {
        buffer: data,
        width: info.width,
        height: info.height,
        channels: info.channels,
      });
      canvasFactory.destroy(main);
      page.cleanup();
    }
  } finally {
    await (proxy as { destroy?: () => Promise<void> }).destroy?.();
  }

  const crops: Array<{
    readonly buffer: Buffer;
    readonly width: number;
    readonly height: number;
    readonly channels: 1 | 2 | 3 | 4;
  }> = [];
  for (const region of normalizedRegions) {
    const pageImg = pageBufferCache.get(region.page)!;
    const padX = Math.max(Math.round(dpi * 0.08), Math.round(pageImg.width * paddingRatio));
    const padY = Math.max(Math.round(dpi * 0.08), Math.round(pageImg.height * paddingRatio));
    const maxLeft = Math.max(0, pageImg.width - 1);
    const maxTop = Math.max(0, pageImg.height - 1);
    const left = Math.min(maxLeft, Math.max(0, Math.floor(region.bbox[0] * pageImg.width) - padX));
    const top = Math.min(maxTop, Math.max(0, Math.floor(region.bbox[1] * pageImg.height) - padY));
    const right = Math.max(left + 1, Math.min(pageImg.width, Math.ceil(region.bbox[2] * pageImg.width) + padX));
    const bottom = Math.max(top + 1, Math.min(pageImg.height, Math.ceil(region.bbox[3] * pageImg.height) + padY));
    const extractW = right - left;
    const extractH = bottom - top;

    let pipeline = sharp(pageImg.buffer, {
      raw: { width: pageImg.width, height: pageImg.height, channels: pageImg.channels },
    }).extract({ left, top, width: extractW, height: extractH });
    if (extractW > maxWidth) {
      pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
    }
    if (normalizedRegions.length === 1) {
      const encoded = await encodeSharpOutput(pipeline, format, options.quality);
      return {
        ...encoded,
        cropHash,
        pageCount,
      };
    }
    const { data, info } = await pipeline.raw().toBuffer({ resolveWithObject: true });
    crops.push({ buffer: data, width: info.width, height: info.height, channels: info.channels });
  }

  const dividerHeight = 14;
  const totalWidth = Math.max(...crops.map((c) => c.width));
  const totalHeight = crops.reduce((sum, c) => sum + c.height, 0) + dividerHeight * (crops.length - 1);
  const dividerSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalWidth}" height="${dividerHeight}"><rect width="100%" height="100%" fill="#f1f5f9"/><line x1="8" y1="${dividerHeight / 2}" x2="${Math.max(16, totalWidth - 8)}" y2="${dividerHeight / 2}" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="6 4"/></svg>`,
    "utf8",
  );

  const composites: OverlayOptions[] = [];
  let offsetY = 0;
  for (let i = 0; i < crops.length; i += 1) {
    if (i > 0) {
      composites.push({ input: dividerSvg, left: 0, top: offsetY });
      offsetY += dividerHeight;
    }
    const crop = crops[i]!;
    composites.push({
      input: crop.buffer,
      raw: { width: crop.width, height: crop.height, channels: crop.channels },
      left: 0,
      top: offsetY,
    });
    offsetY += crop.height;
  }

  const stitched = sharp({
    create: {
      width: totalWidth,
      height: totalHeight,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 1 },
    },
  }).composite(composites);

  const encoded = await encodeSharpOutput(stitched, format, options.quality);
  return {
    ...encoded,
    cropHash,
    pageCount,
  };
}

/**
 * Renders a PDF page (or normalized `[x0, y0, x1, y1]` crop) or normalizes a raster image to WebP in a single pass.
 */
export async function renderVisualDocumentPage(
  bytes: Uint8Array,
  options: RenderVisualDocumentPageOptions,
): Promise<RenderedVisualDocumentPage> {
  if (options.bbox !== undefined) {
    const [x0, y0, x1, y1] = options.bbox;
    PdfFormatError.invariant(
      options.bbox.length === 4 &&
        options.bbox.every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) &&
        x1 > x0 &&
        y1 > y0,
      "PDF_INVALID_INPUT",
      "Координаты bbox должны быть в пределах [0..1] с x1 > x0 и y1 > y0.",
    );
  }
  if (options.maxDim !== undefined) {
    PdfFormatError.invariant(
      typeof options.maxDim === "number" && Number.isFinite(options.maxDim) && options.maxDim >= 1,
      "PDF_INVALID_INPUT",
      "Некорректный параметр maxDim для визуального рендера.",
    );
  }

  const page = options.page ?? 1;
  const maxDim = options.maxDim !== undefined ? Math.round(options.maxDim) : 1600;
  const quality = options.quality ?? 85;
  const detected = detectDocumentKind({ name: options.name, mime: options.mime ?? "", bytes });

  if (!("kind" in detected) || (detected.kind !== "pdf" && detected.kind !== "image")) {
    throw new PdfFormatError(
      "UNSUPPORTED_VISUAL_KIND",
      `Визуальный просмотр поддерживается только для PDF и изображений (файл "${options.name}").`,
    );
  }

  if (detected.kind === "image") {
    PdfFormatError.invariant(
      page === 1,
      "PDF_PARSE_ERROR",
      `Для изображения доступна только страница 1 (запрошена ${page}).`,
    );
    const { data, info } = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize({ width: maxDim, height: maxDim, fit: "inside", withoutEnlargement: true })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    return {
      mime: "image/webp",
      width: info.width,
      height: info.height,
      page: 1,
      pageCount: 1,
      bytes: new Uint8Array(data),
    };
  }

  if (options.bbox !== undefined) {
    const cropped = await cropPdfRegions(bytes, [{ page, bbox: options.bbox }], {
      ...(options.dpi !== undefined ? { dpi: options.dpi } : {}),
      format: "webp",
      quality,
      maxWidth: maxDim,
    });
    return {
      mime: "image/webp",
      width: cropped.width,
      height: cropped.height,
      page,
      pageCount: cropped.pageCount,
      bytes: new Uint8Array(cropped.buffer),
    };
  }

  const rendered = await renderPdfPageImage(bytes, page, {
    ...(options.dpi !== undefined ? { dpi: options.dpi } : {}),
    format: "webp",
    quality,
    maxDim,
  });
  return {
    mime: "image/webp",
    width: rendered.width,
    height: rendered.height,
    page,
    pageCount: rendered.pageCount,
    bytes: new Uint8Array(rendered.buffer),
  };
}

/**
 * Inspects a raster image (PNG, JPEG, WebP, etc.) via `sharp` and produces a `DocumentDigest` (`kind: "image"`, `status: "needs_ocr"`).
 */
export async function parseImageDigest(
  input: BinaryInput,
  options: { readonly fileId?: string } = {},
): Promise<DocumentDigest> {
  const bytes = toOwnedPdfBytes(input);
  try {
    const meta = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    const width = meta.width && meta.width > 0 ? meta.width : undefined;
    const height = meta.height && meta.height > 0 ? meta.height : undefined;
    return {
      version: 1,
      ...(options.fileId ? { fileId: options.fileId } : {}),
      kind: "image",
      status: "needs_ocr",
      parsed: "ok",
      pageCount: 1,
      pages: [
        {
          page: 1,
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          mode: "scan_needed",
          text: "",
          blocks: [],
        },
      ],
      fullText: "",
    };
  } catch (error) {
    return {
      version: 1,
      ...(options.fileId ? { fileId: options.fileId } : {}),
      kind: "image",
      status: "broken",
      parsed: "broken",
      error: error instanceof Error ? error.message : String(error),
      fullText: "",
    };
  }
}
