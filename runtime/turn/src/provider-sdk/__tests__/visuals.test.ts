import { expect, it } from "vitest";

import { readVisual, runWithVisualReader } from "../visuals.js";

it("reads nothing outside runWithVisualReader", () => {
  expect(readVisual("s1", "pic")).toBeNull();
});

it("routes reads within runWithVisualReader and stops after scope exit", () => {
  const seen: string[] = [];
  const res = runWithVisualReader(
    (sessionId, id) => {
      seen.push(`${sessionId}/${id}`);
      return id === "pic" ? new Uint8Array([1, 2, 3]) : null;
    },
    () => ({ hit: [...(readVisual("s1", "pic") ?? [])], miss: readVisual("s1", "gone"), seen }),
  );
  expect(res).toEqual({
    hit: [1, 2, 3],
    miss: null,
    seen: ["s1/pic", "s1/gone"],
  });
  expect(readVisual("s1", "pic")).toBeNull();
});

it("isolates concurrent async contexts via runWithVisualReader", async () => {
  const [a, b, unbound] = await Promise.all([
    runWithVisualReader(
      () => new Uint8Array([10]),
      async () => {
        await new Promise((_resolve) => setTimeout(_resolve, 10));
        return [...(readVisual("s1", "pic") ?? [])];
      },
    ),
    runWithVisualReader(
      () => new Uint8Array([20]),
      async () => {
        await new Promise((_resolve) => setTimeout(_resolve, 5));
        return [...(readVisual("s1", "pic") ?? [])];
      },
    ),
    Promise.resolve().then(() => readVisual("s1", "pic")),
  ]);
  expect({ a, b, unbound }).toEqual({ a: [10], b: [20], unbound: null });
});
