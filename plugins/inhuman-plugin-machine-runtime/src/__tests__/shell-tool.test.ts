import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { cleanupSessionShellSpills, runShell, shellSpillDir } from "../shell-tool.js";

describe("shellTool spill and stderr handling", () => {
  const roots: string[] = [];
  const sessions: string[] = [];

  function tempRoot(): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "shell-tool-unit-")));
    roots.push(dir);
    return dir;
  }

  afterEach(async () => {
    for (const sid of sessions.splice(0)) {
      await cleanupSessionShellSpills(sid);
    }
    for (const dir of roots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("populates stdout and stderr separately while streaming combined onTail", async () => {
    const root = tempRoot();
    const sessionId = `shell-stderr-${Date.now()}`;
    sessions.push(sessionId);
    let lastLive = "";

    const res = await runShell(
      { command: "printf 'out-line\\n'; printf 'err-line\\n' >&2" },
      {
        root,
        sessionId,
        toolCallId: "call-1",
        onTail: (frame) => {
          lastLive = frame.text;
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(res.value.stdout).toBe("out-line\n");
    expect(res.value.stderr).toBe("err-line\n");
    expect(lastLive).toContain("out-line");
    expect(lastLive).toContain("err-line");
    expect(existsSync(shellSpillDir(sessionId))).toBe(false);
  });

  it("opens spill lazily only on overflow, enforces maxSpillBytes, and cleans up per session", async () => {
    const root = tempRoot();
    const sessionId = `shell-spill-${Date.now()}`;
    sessions.push(sessionId);

    // Within tailBytes -> zero spill directory created.
    const small = await runShell(
      { command: "printf 'small-output'" },
      { root, sessionId, toolCallId: "small-call", tailBytes: 1024, maxSpillBytes: 256 },
    );
    expect(small.ok).toBe(true);
    expect(existsSync(shellSpillDir(sessionId))).toBe(false);

    // Exceeds tailBytes -> spill opened, prefix preserved, capped at maxSpillBytes + truncation notice.
    const big = await runShell(
      { command: "printf 'PREFIX:'; awk 'BEGIN{for(i=0;i<3000;i++) printf \"x\"}'; printf ':SUFFIX'" },
      { root, sessionId, toolCallId: "big-call", tailBytes: 1024, maxSpillBytes: 256 },
    );
    expect(big.ok).toBe(true);
    expect(big.value.truncated).toBe(true);
    expect(big.value.stdout).toContain(":SUFFIX");

    const spillFile = path.join(shellSpillDir(sessionId), "big-call.log");
    expect(existsSync(spillFile)).toBe(true);
    const content = readFileSync(spillFile, "utf8");
    expect(content.startsWith("PREFIX:")).toBe(true);
    expect(content).toContain("spill truncated at 256 bytes");
    expect(statSync(spillFile).size).toBeLessThan(400);

    await cleanupSessionShellSpills(sessionId);
    expect(existsSync(shellSpillDir(sessionId))).toBe(false);
  });
});
