import {
  DEFAULT_VISUAL_MAX_BYTES,
  DEFAULT_VISUAL_MAX_EDGE,
  VISUAL_TOO_LARGE,
  VISUAL_UNREADABLE,
  type CanonicalVisualMime,
  type FitImageInput,
  type FitImageOutput,
  type ImageProcessorPort,
} from "./image-processor.js";

type SharpFn = typeof import("sharp").default;
type SharpInstance = ReturnType<SharpFn>;

const EXPECTED_FORMAT: Record<CanonicalVisualMime, string> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

const LOSSY_QUALITIES = [85, 72, 58, 42] as const;
const GIF_PALETTES = [256, 128, 64] as const;

let cachedSharp: Promise<SharpFn> | null = null;

function loadSharp(): Promise<SharpFn> {
  return (cachedSharp ??= import("sharp").then((mod) => mod.default));
}

function classifySharpError(error: unknown): typeof VISUAL_TOO_LARGE | typeof VISUAL_UNREADABLE {
  const message = error instanceof Error ? error.message : String(error);
  return /pixel limit|exceeds pixel/i.test(message) ? VISUAL_TOO_LARGE : VISUAL_UNREADABLE;
}

function orientedFrameSize(meta: {
  readonly width?: number;
  readonly height?: number;
  readonly pageHeight?: number;
  readonly pages?: number;
  readonly orientation?: number;
  readonly autoOrient?: { readonly width?: number; readonly height?: number };
}): { readonly width: number; readonly height: number } | null {
  if ((meta.pages ?? 1) > 1) {
    const width = meta.width ?? 0;
    const height = meta.pageHeight ?? meta.height ?? 0;
    return width >= 1 && height >= 1 ? { width, height } : null;
  }
  const autoW = meta.autoOrient?.width;
  const autoH = meta.autoOrient?.height;
  if (autoW !== undefined && autoH !== undefined && autoW >= 1 && autoH >= 1) {
    return { width: autoW, height: autoH };
  }
  const rawW = meta.width ?? 0;
  const rawH = meta.height ?? 0;
  if (rawW < 1 || rawH < 1) return null;
  const orientation = meta.orientation ?? 1;
  return orientation >= 5 && orientation <= 8 ? { width: rawH, height: rawW } : { width: rawW, height: rawH };
}

/**
 * Node media processor powered by `sharp` (`libvips` off-thread worker pool).
 * Lazy-loads native `sharp.node` on first `fit()` invocation so importing the module stays cheap.
 */
export class SharpImageProcessor implements ImageProcessorPort {
  async fit(input: FitImageInput): Promise<FitImageOutput> {
    const maxEdge = input.maxEdge ?? DEFAULT_VISUAL_MAX_EDGE;
    const maxBytes = input.maxBytes ?? DEFAULT_VISUAL_MAX_BYTES;
    const animated = input.mime === "image/gif" || input.mime === "image/webp";

    let sharpFn: SharpFn;
    let meta: Awaited<ReturnType<SharpInstance["metadata"]>>;
    try {
      sharpFn = await loadSharp();
      meta = await sharpFn(input.bytes, { animated, failOn: "error" }).metadata();
    } catch (error) {
      return { ok: false, reason: classifySharpError(error) };
    }

    if (meta.format !== EXPECTED_FORMAT[input.mime]) {
      return { ok: false, reason: VISUAL_UNREADABLE };
    }
    const orig = orientedFrameSize(meta);
    if (orig === null) {
      return { ok: false, reason: VISUAL_UNREADABLE };
    }

    const orientation = meta.orientation ?? 1;
    const needsResize = orig.width > maxEdge || orig.height > maxEdge;
    const needsOrient = orientation !== 1;
    const needsRecompress = input.bytes.byteLength > maxBytes;

    if (!needsResize && !needsOrient && !needsRecompress) {
      try {
        await sharpFn(input.bytes, { animated, failOn: "error" }).stats();
      } catch (error) {
        return { ok: false, reason: classifySharpError(error) };
      }
      return {
        ok: true,
        mime: input.mime,
        bytes: input.bytes,
        width: orig.width,
        height: orig.height,
        resizedFrom: null,
      };
    }

    const canRotate = (meta.pages ?? 1) === 1 || orientation <= 4;
    const buildPipeline = (): SharpInstance => {
      let pipeline = sharpFn(input.bytes, { animated, failOn: "error" });
      if (canRotate) pipeline = pipeline.rotate();
      if (needsResize) {
        pipeline = pipeline.resize({
          width: maxEdge,
          height: maxEdge,
          fit: "inside",
          withoutEnlargement: true,
        });
      }
      return pipeline;
    };

    const runEncoded = async (encode: (pipeline: SharpInstance) => SharpInstance) => {
      const result = await encode(buildPipeline()).toBuffer({ resolveWithObject: true });
      const info = result.info as { readonly width: number; readonly height: number; readonly pageHeight?: number };
      return {
        data: result.data,
        width: info.width,
        height: info.pageHeight ?? info.height,
      };
    };

    const tryAttempts = async (
      encoders: readonly ((pipeline: SharpInstance) => SharpInstance)[],
    ): Promise<FitImageOutput> => {
      try {
        for (const encode of encoders) {
          const out = await runEncoded(encode);
          if (out.width < 1 || out.height < 1) {
            return { ok: false, reason: VISUAL_UNREADABLE };
          }
          if (out.data.byteLength <= maxBytes) {
            const shrunk = out.width < orig.width || out.height < orig.height;
            return {
              ok: true,
              mime: input.mime,
              bytes: out.data,
              width: out.width,
              height: out.height,
              resizedFrom: shrunk ? orig : null,
            };
          }
        }
        return { ok: false, reason: VISUAL_TOO_LARGE };
      } catch (error) {
        return { ok: false, reason: classifySharpError(error) };
      }
    };

    switch (input.mime) {
      case "image/jpeg":
        return tryAttempts(LOSSY_QUALITIES.map((quality) => (p) => p.jpeg({ quality, mozjpeg: true })));
      case "image/webp":
        return tryAttempts(LOSSY_QUALITIES.map((quality) => (p) => p.webp({ quality })));
      case "image/gif":
        return tryAttempts(GIF_PALETTES.map((colours) => (p) => p.gif({ colours })));
      case "image/png":
        return tryAttempts([
          (p) => p.png({ compressionLevel: 9 }),
          (p) => p.png({ compressionLevel: 9, palette: true }),
        ]);
    }
  }
}

export const defaultSharpImageProcessor = new SharpImageProcessor();
