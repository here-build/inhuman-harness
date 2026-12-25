import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { doorLogPath, redactDoorUrl, startDoorProcess } from "../web-door.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe("web-door log hardening", () => {
  it("redacts ?token= from logged door URLs", () => {
    expect(redactDoorUrl("http://127.0.0.1:8787/?token=supersecret")).toBe("http://127.0.0.1:8787/");
    expect(redactDoorUrl("http://127.0.0.1:8787/?foo=1&token=supersecret&bar=2")).toBe(
      "http://127.0.0.1:8787/?foo=1&bar=2",
    );
    expect(redactDoorUrl("http://127.0.0.1:8787/")).toBe("http://127.0.0.1:8787/");
  });

  it("creates web.log with 0o600 permissions", async () => {
    const kernel = makeTempDir("web-door-log-");
    // Spawn with a non-existent entry so it exits immediately after opening web.log with 0o600.
    await expect(startDoorProcess(join(kernel, "missing-entry.js"), kernel, 0)).rejects.toThrow();
    const mode = statSync(doorLogPath(kernel)).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});
