import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { FileFinderPool, finderFor, runWithFileFinderPool } from "../index.js";

describe("FileFinderPool", () => {
  const dirs: string[] = [];

  function tempWorkspace(): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "fff-pool-")));
    writeFileSync(path.join(dir, "sample.txt"), "hello pool\n");
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases and destroys native FileFinder handles on release() and dispose()", async () => {
    const dirA = tempWorkspace();
    const dirB = tempWorkspace();
    const pool = new FileFinderPool();

    const finderA = await runWithFileFinderPool(pool, () => finderFor(dirA));
    const finderA2 = await pool.acquire(dirA);
    expect(finderA2).toBe(finderA);
    expect(finderA.isDestroyed).toBe(false);
    expect(pool.size).toBe(1);

    pool.release(dirA);
    expect(finderA.isDestroyed).toBe(true);
    expect(pool.size).toBe(0);

    const finderB = await pool.acquire(dirB);
    expect(finderB.isDestroyed).toBe(false);
    expect(pool.size).toBe(1);

    pool[Symbol.dispose]();
    expect(pool.disposed).toBe(true);
    expect(finderB.isDestroyed).toBe(true);
    expect(pool.size).toBe(0);

    await expect(pool.acquire(dirB)).rejects.toThrow(/acquire: disposed/);
  });
});
