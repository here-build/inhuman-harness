import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { FileSetWatcher } from "../watchFiles.js";

it("set refuses a disposed watcher", () => {
  const watcher = new FileSetWatcher([], () => undefined);
  watcher[Symbol.dispose]();
  watcher[Symbol.dispose]();
  expect(watcher.disposed).toBe(true);
  expect(() => watcher.set(["/tmp/absent-after-dispose"])).toThrow("set: disposed");
});

it("keeps watching across repeated atomic temp-file rename replacements", async () => {
  const dir = mkdtempSync(join(tmpdir(), "watch-atomic-rename-"));
  const target = join(dir, "config.json");
  writeFileSync(target, JSON.stringify({ step: 0 }));

  let hits = 0;
  const watcher = new FileSetWatcher(
    [target],
    () => {
      hits += 1;
    },
    { debounceMs: 25, pollIntervalMs: 25 },
  );

  try {
    const waitHits = async (want: number): Promise<void> => {
      const deadline = Date.now() + 2500;
      while (hits < want) {
        if (Date.now() >= deadline) throw new Error(`expected ${want} hits, got ${hits}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };

    const tmp1 = join(dir, ".tmp-1");
    writeFileSync(tmp1, JSON.stringify({ step: 1 }));
    renameSync(tmp1, target);
    await waitHits(1);

    const tmp2 = join(dir, ".tmp-2");
    writeFileSync(tmp2, JSON.stringify({ step: 2 }));
    renameSync(tmp2, target);
    await waitHits(2);

    expect(hits).toBeGreaterThanOrEqual(2);
  } finally {
    watcher[Symbol.dispose]();
    rmSync(dir, { recursive: true, force: true });
  }
});
