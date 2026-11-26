import { expect, it } from "vitest";

import { readBlob, runWithBlobReader } from "../blobs.js";

const SHA = "a".repeat(64);
const OTHER = "b".repeat(64);

it("reads nothing outside runWithBlobReader", () => {
  expect(readBlob(SHA)).toBeNull();
});

it("routes reads within runWithBlobReader and returns null after scope exit", () => {
  const seen: string[] = [];
  const res = runWithBlobReader(
    (sha256) => {
      seen.push(sha256);
      return sha256 === SHA ? new Uint8Array([1, 2, 3]) : null;
    },
    () => ({ hit: [...(readBlob(SHA) ?? [])], miss: readBlob(OTHER), seen }),
  );
  expect(res).toEqual({
    hit: [1, 2, 3],
    miss: null,
    seen: [SHA, OTHER],
  });
  expect(readBlob(SHA)).toBeNull();
});

it("nested runWithBlobReader overrides outer scope without leaking", () => {
  const out = runWithBlobReader(
    () => new Uint8Array([1]),
    () => {
      const inner = runWithBlobReader(
        () => new Uint8Array([2]),
        () => [...(readBlob(SHA) ?? [])],
      );
      return { outer: [...(readBlob(SHA) ?? [])], inner };
    },
  );
  expect(out).toEqual({ outer: [1], inner: [2] });
});

it("isolates concurrent async contexts via runWithBlobReader", async () => {
  const [a, b, unbound] = await Promise.all([
    runWithBlobReader(
      () => new Uint8Array([1]),
      async () => {
        await new Promise((_resolve) => setTimeout(_resolve, 10));
        return [...(readBlob(SHA) ?? [])];
      },
    ),
    runWithBlobReader(
      () => new Uint8Array([2]),
      async () => {
        await new Promise((_resolve) => setTimeout(_resolve, 5));
        return [...(readBlob(SHA) ?? [])];
      },
    ),
    Promise.resolve().then(() => readBlob(SHA)),
  ]);
  expect({ a, b, unbound }).toEqual({ a: [1], b: [2], unbound: null });
});
