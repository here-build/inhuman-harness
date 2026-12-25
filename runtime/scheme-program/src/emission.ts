/**
 * Closure windows for one evaluation. The store is discarded: the track is
 * stamped on the child, and that is the record a replay matches.
 *
 * Arrival 0.13+ computes branch tracks natively in Rust/Wasm without JS
 * `closureSites` maps, so `harnessEmission` only needs the lightweight envelope
 * to activate emission tracking on `RunContext`.
 */
import type { ExecOptions } from "@here.build/arrival";

export type ProgramEmission = NonNullable<ExecOptions["emission"]>;

const store: ProgramEmission["store"] = {
  async append() {},
  async allocateSeq() {
    return 0;
  },
  async readStream() {
    return [];
  },
  async getHeader() {
    return undefined;
  },
  async putHeader() {},
};

const payloads: ProgramEmission["payloads"] = {
  async put() {},
  async get() {
    throw new Error("program emission does not read payloads");
  },
  async settle() {},
  async evict() {},
};

export function harnessEmission(): ProgramEmission {
  return {
    store,
    payloads,
    regionId: "harness",
    coordinate: { templateHash: "harness", ordinalPath: [0], regionEpoch: "run" },
  };
}
