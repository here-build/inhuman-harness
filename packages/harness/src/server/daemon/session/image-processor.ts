export const VISUAL_UNREADABLE = "the picture could not be read";
export const VISUAL_TOO_LARGE = "the picture is too large";
export const VISUAL_TYPE = "this picture type can't be sent";

export const DEFAULT_VISUAL_MAX_EDGE = 2048;
export const DEFAULT_VISUAL_MAX_BYTES = 5 * 1024 * 1024;

export type CanonicalVisualMime = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface FitImageInput {
  readonly mime: CanonicalVisualMime;
  readonly bytes: Uint8Array;
  readonly maxEdge?: number;
  readonly maxBytes?: number;
}

export type FitImageOutput =
  | {
      readonly ok: true;
      readonly mime: CanonicalVisualMime;
      readonly bytes: Uint8Array;
      readonly width: number;
      readonly height: number;
      readonly resizedFrom: { readonly width: number; readonly height: number } | null;
    }
  | {
      readonly ok: false;
      readonly reason: typeof VISUAL_UNREADABLE | typeof VISUAL_TOO_LARGE | typeof VISUAL_TYPE;
    };

/** Pluggable daemon media processor boundary (e.g. {@link SharpImageProcessor} in Node). */
export interface ImageProcessorPort {
  fit(input: FitImageInput): Promise<FitImageOutput>;
}
