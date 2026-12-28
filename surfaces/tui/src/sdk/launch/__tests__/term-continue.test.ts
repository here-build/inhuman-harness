import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionRoot } from "@inhuman.tools/harness-model";
import { afterEach, describe, expect, it } from "vitest";

import { termContinuePath } from "@inhuman.tools/harness-commons/paths";
import { pickContinueSession } from "../continue-pick.js";
import { clearTermContinue, readTermContinue, stampTermContinue } from "../term-continue.js";
import { termSessionKey } from "../term-session-key.js";

describe("local term-continue.json", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "harness-term-continue-"));
    dirs.push(dir);
    return dir;
  }

  it("returns empty map when missing and skips stamping for workers or empty terminal keys", async () => {
    const root = makeRoot();
    const file = termContinuePath(root);

    expect(await readTermContinue(root)).toEqual({});

    const worker = new SessionRoot({ sessionId: "w-1", path: "/tmp/p" });
    worker.agent.spec.recipeScope = "session";
    await stampTermContinue(root, { TERM_SESSION_ID: "tab-1" }, worker);

    const conv = new SessionRoot({ sessionId: "s-1", path: "/tmp/p" });
    await stampTermContinue(root, {}, conv);

    expect(existsSync(file)).toBe(false);
    expect(await readTermContinue(root)).toEqual({});
  });

  it("atomically writes and clears join(kernelRoot, 'term-continue.json') with mode 0o600", async () => {
    const root = makeRoot();
    const file = termContinuePath(root);
    const envA = { TERM_SESSION_ID: "w0t0p0:tab-alpha" };
    const envB = { TMUX: "/tmp/tmux-501/default,100,0", TMUX_PANE: "%2" };
    const keyA = termSessionKey(envA)!;
    const keyB = termSessionKey(envB)!;

    await stampTermContinue(root, envA, new SessionRoot({ sessionId: "sess-a1", path: "/tmp/p" }));
    await stampTermContinue(root, envB, new SessionRoot({ sessionId: "sess-b1", path: "/tmp/p" }));
    await stampTermContinue(root, envA, new SessionRoot({ sessionId: "sess-a2", path: "/tmp/p" }));

    expect(await readTermContinue(root)).toEqual({
      [keyA]: "sess-a2",
      [keyB]: "sess-b1",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual(["term-continue.json"]);

    await clearTermContinue(root, keyA);
    expect(await readTermContinue(root)).toEqual({
      [keyB]: "sess-b1",
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual(["term-continue.json"]);

    await clearTermContinue(root, "nonexistent-key");
    expect(await readTermContinue(root)).toEqual({
      [keyB]: "sess-b1",
    });
  });

  it("handles parallel stamps safely and tolerates corrupt JSON", async () => {
    const root = makeRoot();
    const file = termContinuePath(root);

    await Promise.all([
      stampTermContinue(root, { TERM_SESSION_ID: "tab-1" }, new SessionRoot({ sessionId: "s-1", path: "/tmp/p" })),
      stampTermContinue(root, { TERM_SESSION_ID: "tab-2" }, new SessionRoot({ sessionId: "s-2", path: "/tmp/p" })),
      stampTermContinue(root, { TERM_SESSION_ID: "tab-3" }, new SessionRoot({ sessionId: "s-3", path: "/tmp/p" })),
    ]);

    expect(await readTermContinue(root)).toEqual({
      "emu=tab-1": "s-1",
      "emu=tab-2": "s-2",
      "emu=tab-3": "s-3",
    });
    expect(readdirSync(root)).toEqual(["term-continue.json"]);

    writeFileSync(file, "{broken json", { encoding: "utf8", mode: 0o600 });
    expect(await readTermContinue(root)).toEqual({});

    await stampTermContinue(root, { TERM_SESSION_ID: "tab-9" }, new SessionRoot({ sessionId: "s-9", path: "/tmp/p" }));
    expect(await readTermContinue(root)).toEqual({ "emu=tab-9": "s-9" });
  });

  it("integrates with pickContinueSession and clears stale keys locally", async () => {
    const root = makeRoot();
    const env = { TERM_SESSION_ID: "tab-stale" };
    const key = termSessionKey(env)!;
    await stampTermContinue(root, env, new SessionRoot({ sessionId: "s-deleted", path: "/tmp/p" }));

    const picked = await pickContinueSession({
      key,
      termContinue: await readTermContinue(root),
      sessions: {
        "s-live": { lastMessageAt: 50 },
      },
      occupied: new Set(),
      sessionExists: async (id) => id === "s-live",
    });
    expect(picked).toEqual({ sessionId: "s-live", staleKeyToClear: key });

    if (picked.staleKeyToClear !== null) {
      await clearTermContinue(root, picked.staleKeyToClear);
    }
    expect(await readTermContinue(root)).toEqual({});
  });
});
