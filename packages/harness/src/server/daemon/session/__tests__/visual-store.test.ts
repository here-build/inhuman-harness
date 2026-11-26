import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";

import { MemoryBlobBucket } from "../../../blobs/memory-bucket.js";
import { BlobStore } from "../../../blobs/store.js";
import type { ImageProcessorPort } from "../image-processor.js";
import {
  BlobBackedVisualStore,
  decodeVisualBytes,
  fitVisual,
  FsVisualStore,
  modelSeesImages,
  VISUAL_TOO_LARGE,
  VISUAL_TYPE,
  VISUAL_UNREADABLE,
} from "../visual-store.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "visual-store-"));
  roots.push(root);
  return root;
}

async function solidPng(width: number, height: number): Promise<Buffer> {
  return await sharp({
    create: { width, height, channels: 4, background: { r: 24, g: 48, b: 96, alpha: 1 } },
  })
    .png()
    .toBuffer();
}

async function solidJpeg(width: number, height: number, orientation?: number): Promise<Buffer> {
  let pipeline = sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 80, b: 40 } },
  });
  if (orientation !== undefined) {
    pipeline = pipeline.withMetadata({ orientation });
  }
  return await pipeline.jpeg({ quality: 85 }).toBuffer();
}

async function solidWebp(width: number, height: number): Promise<Buffer> {
  return await sharp({
    create: { width, height, channels: 4, background: { r: 10, g: 140, b: 90, alpha: 1 } },
  })
    .webp({ quality: 85 })
    .toBuffer();
}

async function animatedGif(width: number, height: number, pages = 2): Promise<Buffer> {
  const frames = await Promise.all(
    Array.from({ length: pages }, (_, i) =>
      sharp({
        create: { width, height, channels: 4, background: { r: (i * 80) % 256, g: 120, b: 200, alpha: 1 } },
      })
        .png()
        .toBuffer(),
    ),
  );
  return await sharp(frames, { join: { animated: true } })
    .gif()
    .toBuffer();
}

describe("visual store", () => {
  it("downscales a wide png and names the original size", async () => {
    const fit = await fitVisual({ mime: "image/png", bytes: await solidPng(3000, 10), sourcePath: " shot.png " });
    expect(fit.ok).toBe(true);
    if (!fit.ok) return;
    expect(fit.width).toBe(2048);
    expect(fit.height).toBe(7);
    expect(fit.resizedFrom).toEqual({ width: 3000, height: 10 });
    expect(fit.mime).toBe("image/png");
    expect(fit.sourcePath).toBe("shot.png");
    expect((await sharp(fit.bytes).metadata()).width).toBe(2048);
  });

  it("downscales oversized jpeg & webp, handles EXIF orientation & animated gif frames, and rejects corrupt/spoofed input", async () => {
    const small = await fitVisual({ mime: "image/png", bytes: await solidPng(8, 8) });
    expect(small.ok).toBe(true);
    if (!small.ok) return;
    expect(small.resizedFrom).toBeNull();

    const fittedJpeg = await fitVisual({ mime: "image/jpeg", bytes: await solidJpeg(3000, 8) });
    expect(fittedJpeg.ok).toBe(true);
    if (fittedJpeg.ok) {
      expect(fittedJpeg.width).toBe(2048);
      expect(fittedJpeg.height).toBe(5);
      expect(fittedJpeg.resizedFrom).toEqual({ width: 3000, height: 8 });
      expect(fittedJpeg.mime).toBe("image/jpeg");
    }

    const fittedWebp = await fitVisual({ mime: "image/webp", bytes: await solidWebp(3000, 8) });
    expect(fittedWebp.ok).toBe(true);
    if (fittedWebp.ok) {
      expect(fittedWebp.width).toBe(2048);
      expect(fittedWebp.resizedFrom).toEqual({ width: 3000, height: 8 });
    }

    // EXIF orientation=6 on 30x10 physical pixels becomes 10x30 oriented pixels without reporting resizedFrom.
    const rotated = await fitVisual({ mime: "image/jpeg", bytes: await solidJpeg(30, 10, 6) });
    expect(rotated.ok).toBe(true);
    if (rotated.ok) {
      expect({ width: rotated.width, height: rotated.height, resizedFrom: rotated.resizedFrom }).toEqual({
        width: 10,
        height: 30,
        resizedFrom: null,
      });
    }

    // Multi-frame animated GIF preserves single-frame height (not pages * pageHeight!).
    const gifFit = await fitVisual({ mime: "image/gif", bytes: await animatedGif(16, 12, 3) });
    expect(gifFit.ok).toBe(true);
    if (gifFit.ok) {
      expect({ width: gifFit.width, height: gifFit.height }).toEqual({ width: 16, height: 12 });
    }

    // Oversized animated GIF downscales per frame while preserving frame height aspect ratio.
    const bigGifFit = await fitVisual({ mime: "image/gif", bytes: await animatedGif(3000, 10, 2) });
    expect(bigGifFit.ok).toBe(true);
    if (bigGifFit.ok) {
      expect(bigGifFit.width).toBe(2048);
      expect(bigGifFit.height).toBe(7);
      expect(bigGifFit.resizedFrom).toEqual({ width: 3000, height: 10 });
    }

    expect(await fitVisual({ mime: "image/tiff", bytes: await solidPng(8, 8) })).toEqual({
      ok: false,
      reason: VISUAL_TYPE,
    });
    expect(await fitVisual({ mime: "image/jpeg", bytes: Uint8Array.from([1, 2, 3]) })).toEqual({
      ok: false,
      reason: VISUAL_UNREADABLE,
    });
    // Format spoofing (PNG bytes claiming image/jpeg) is rejected as unreadable.
    expect(await fitVisual({ mime: "image/jpeg", bytes: await solidPng(8, 8) })).toEqual({
      ok: false,
      reason: VISUAL_UNREADABLE,
    });

    // Injecting a custom ImageProcessorPort overrides sharp cleanly.
    const customProcessor: ImageProcessorPort = {
      async fit(req) {
        expect(req.mime).toBe("image/png");
        return { ok: false, reason: VISUAL_TOO_LARGE };
      },
    };
    expect(await fitVisual({ mime: "image/png", bytes: await solidPng(4, 4) }, customProcessor)).toEqual({
      ok: false,
      reason: VISUAL_TOO_LARGE,
    });
  });

  it("preserves real image MIME in BlobBackedVisualStore.write", async () => {
    const bucket = new MemoryBlobBucket();
    const blobs = new BlobStore(bucket);
    const visuals = new BlobBackedVisualStore({ blobs });
    const pngBytes = await solidPng(4, 4);
    visuals.write("sess-mime", "pic-png", pngBytes, "image/png");
    const listed = bucket.listSync().keys;
    expect(listed).toHaveLength(1);
    const body = blobs.readSync(listed[0]!.slice("sha256/".length));
    expect(body?.mime).toBe("image/png");
  });

  it("uses exact model metadata rather than model names", () => {
    const capabilities = {
      arbitrary: { inputModalities: ["text", "image"] },
      "gpt-4o": { supportsVision: false },
      "claude-3": { inputModalities: ["text"] },
      contradictory: { inputModalities: ["image"], supportsVision: false },
      boolean: { supportsVision: true },
    };
    expect(modelSeesImages("arbitrary", capabilities)).toBe(true);
    expect(modelSeesImages("gpt-4o", capabilities)).toBe(false);
    expect(modelSeesImages("claude-3", capabilities)).toBe(false);
    expect(modelSeesImages("contradictory", capabilities)).toBe(false);
    expect(modelSeesImages("boolean", capabilities)).toBe(true);
    expect(modelSeesImages("gpt-4o-mini", capabilities)).toBe(true);
    expect(modelSeesImages("GPT-4o", capabilities)).toBe(true);
    expect(modelSeesImages(" gpt-4o ", capabilities)).toBe(false);
  });

  it("allows unknown support but rejects empty model ids", () => {
    expect(modelSeesImages("gpt-6.1-sol", undefined)).toBe(true);
    expect(modelSeesImages("unknown", {})).toBe(true);
    expect(modelSeesImages("unknown", { unknown: {} })).toBe(true);
    expect(modelSeesImages("unknown", { unknown: { inputModalities: [] } })).toBe(true);
    expect(modelSeesImages("unknown", { unknown: { inputModalities: "text" } })).toBe(true);
    expect(modelSeesImages("unknown", { unknown: { inputModalities: [null] } })).toBe(true);
    expect(modelSeesImages("", undefined)).toBe(false);
    expect(modelSeesImages("  ", {})).toBe(false);
  });

  it("stores bytes beside the session and rejects a path id", () => {
    const root = tempRoot();
    const visuals = new FsVisualStore(root);
    const payload = Uint8Array.from([9, 8, 7]);
    visuals.write("sess-1", "pic-1", payload);
    expect([...(visuals.read("sess-1", "pic-1") ?? [])]).toEqual([9, 8, 7]);
    expect(statSync(join(root, "visuals", "sess-1", "pic-1")).mode & 0o777).toBe(0o600);
    expect(() => visuals.write("../etc", "passwd", payload)).toThrow(/rejected/);
    expect(visuals.read("../etc", "passwd")).toBeNull();
    expect(visuals.read("sess-1", "missing")).toBeNull();
    expect([...(decodeVisualBytes(Buffer.from("hi").toString("base64")) ?? [])]).toEqual([104, 105]);
    expect(decodeVisualBytes("not base64!!!!")).toBeNull();
    expect(decodeVisualBytes("data:image/png;base64,aaaa")).toBeNull();
  });
});
