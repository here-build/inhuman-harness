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
    if (process.platform !== "win32") {
      expect(statSync(shellSpillDir(sessionId)).mode & 0o777).toBe(0o700);
      expect(statSync(spillFile).mode & 0o777).toBe(0o600);
    }
    const content = readFileSync(spillFile, "utf8");
    expect(content.startsWith("PREFIX:")).toBe(true);
    expect(content).toContain("spill truncated at 256 bytes");
    expect(statSync(spillFile).size).toBeLessThan(400);

    await cleanupSessionShellSpills(sessionId);
    expect(existsSync(shellSpillDir(sessionId))).toBe(false);
  });

  it("kills background grandchild process group on cancel and timeout without hanging", async () => {
    const root = tempRoot();
    const pidFileCancel = path.join(root, "grandchild-cancel.pid");
    const pidFileTimeout = path.join(root, "grandchild-timeout.pid");

    const waitForPidFile = async (file: string): Promise<number> => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (existsSync(file)) {
          const raw = readFileSync(file, "utf8").trim();
          const pid = Number(raw);
          if (Number.isInteger(pid) && pid > 0) return pid;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(`timed out waiting for ${file}`);
    };

    const isPidAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    // 1. Cancel via AbortController
    const ac = new AbortController();
    const cancelStart = Date.now();
    const cancelPromise = runShell(
      { command: `sleep 30 & echo $! > "${pidFileCancel}"; wait`, timeoutMs: 15_000 },
      { root, signal: ac.signal },
    );
    const cancelChildPid = await waitForPidFile(pidFileCancel);
    expect(isPidAlive(cancelChildPid)).toBe(true);
    ac.abort(new DOMException("cancelled", "AbortError"));
    const cancelRes = await cancelPromise;
    const cancelElapsedMs = Date.now() - cancelStart;

    expect(cancelRes.ok).toBe(false);
    expect(cancelRes.value.exitCode).toBeNull();
    expect(cancelElapsedMs).toBeLessThan(3_000);
    // Give OS a brief tick to reap the killed grandchild.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isPidAlive(cancelChildPid)).toBe(false);

    // 2. Timeout via timeoutMs
    const timeoutStart = Date.now();
    const timeoutRes = await runShell(
      { command: `sleep 30 & echo $! > "${pidFileTimeout}"; wait`, timeoutMs: 250 },
      { root },
    );
    const timeoutElapsedMs = Date.now() - timeoutStart;
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.value.exitCode).toBeNull();
    expect(timeoutRes.text).toMatch(/timed out/i);
    expect(timeoutElapsedMs).toBeLessThan(3_000);
    if (existsSync(pidFileTimeout)) {
      const timeoutChildPid = Number(readFileSync(pidFileTimeout, "utf8").trim());
      if (Number.isInteger(timeoutChildPid) && timeoutChildPid > 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(isPidAlive(timeoutChildPid)).toBe(false);
      }
    }
  }, 10_000);
});
