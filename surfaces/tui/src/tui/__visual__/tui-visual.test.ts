import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { UiSlotRow } from "@inhuman.tools/harness-contract";
import { STATUSLINE_NOTE_SEP } from "@inhuman.tools/harness-model";
import { TuiTest, type Cell, type TextStyleExpectation } from "@microsoft/tui-test";
import { describe, expect, it } from "vitest";

const FIXTURE_PATH = fileURLToPath(new URL("fixtures/pilot-app.ts", import.meta.url));
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type PilotHandle = {
  readonly terminal: TuiTest;
  readonly controlUrl: string;
  readonly sessionId: string;
  readonly tmpDir: string;
  postSlots(delta: { upserts?: UiSlotRow[]; deletes?: string[]; reset?: boolean }): Promise<void>;
  shutdown(): Promise<void>;
};

function makeSlotRow(
  sessionId: string,
  slotId: UiSlotRow["slotId"],
  ownerId: string,
  node: Record<string, unknown>,
  revision = 1,
): UiSlotRow {
  return {
    id: `${sessionId}:${slotId}:${ownerId}`,
    kernelId: "pilot-kernel",
    sessionId,
    slotId,
    ownerId,
    revision,
    nodeJson: JSON.stringify(node),
    updatedAtMs: 1_000,
  };
}

async function waitForControl(controlFile: string, timeoutMs = 10_000): Promise<{ url: string; sessionId: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = await readFile(controlFile, "utf8");
      const parsed = JSON.parse(raw) as { url?: unknown; sessionId?: unknown };
      if (typeof parsed.url === "string" && typeof parsed.sessionId === "string") {
        return { url: parsed.url, sessionId: parsed.sessionId };
      }
    } catch {
      // Fixture has not bound its control server yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`pilot fixture did not write control file within ${timeoutMs}ms`);
}

async function withPilot(
  opts: { cols?: number; rows?: number; scenario?: string; cwd?: string; model?: string },
  fn: (pilot: PilotHandle) => Promise<void>,
): Promise<void> {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "tui-visual-pilot-"));
  const controlFile = path.join(tmpDir, "control.json");
  const terminal = TuiTest.ephemeral("harness-tui-pilot");
  try {
    await terminal.run(process.execPath, [FIXTURE_PATH], {
      cols: opts.cols ?? 100,
      rows: opts.rows ?? 30,
      env: {
        TERM: "xterm-256color",
        COLORTERM: "truecolor",
        PILOT_SCENARIO: opts.scenario ?? "conversation",
        PILOT_CWD: opts.cwd ?? "/workspace/demo-app",
        PILOT_MODEL: opts.model ?? "gpt-5",
        PILOT_CONTROL_FILE: controlFile,
      },
    });
    const control = await waitForControl(controlFile);
    await fn({
      terminal,
      controlUrl: control.url,
      sessionId: control.sessionId,
      tmpDir,
      async postSlots(delta) {
        const res = await fetch(`${control.url}/slots`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(delta),
        });
        expect(res.ok).toBe(true);
      },
      async shutdown() {
        const res = await fetch(`${control.url}/shutdown`, { method: "POST" });
        expect(res.ok).toBe(true);
      },
    });
  } finally {
    await terminal.closeQuiet();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function firstStyledStyle(cells: readonly Cell[]): TextStyleExpectation | null {
  for (const cell of cells) {
    if (cell.char.trim() === "") continue;
    if (cell.fg !== "default") {
      return { foreground: String(cell.fg) };
    }
    if (cell.bg !== "default") {
      return { background: String(cell.bg) };
    }
    if (cell.bold) {
      return { bold: true };
    }
    if (cell.dim) {
      return { dim: true };
    }
  }
  return null;
}

describe("Real Tea + real qd visual TUI pilot (@microsoft/tui-test)", () => {
  it("renders initial conversation, alt-screen mode, statusline chrome, and styled cells", async () => {
    await withPilot({ cols: 100, rows: 30, cwd: "/workspace/demo-app", model: "gpt-5" }, async ({ terminal }) => {
      await terminal.getByText("Check why the build failed").expect();
      await terminal.getByText("All checks passed").expect();
      await terminal.getByText("gpt-5").expect();
      await terminal.getByText("OpenAI").expect();
      await terminal.getByText("main").expect();
      await terminal.getByText("ready").expect();
      await terminal.getByText("demo-app").expect();

      const modes = await terminal.getModes();
      expect(modes.alternate_screen).toBe(true);

      const cells = await terminal.cells(0, 0, 100, 30);
      expect(cells.length).toBe(3000);
      const styled = firstStyledStyle(cells);
      if (styled === null) throw new Error("expected at least one styled non-blank cell");
      expect(await terminal.getByStyle(styled).count()).toBeGreaterThan(0);
      expect(await terminal.getByStyle({ bold: true }).count()).toBeGreaterThan(0);
      expect(cells.some((c) => typeof c.fg === "string" && c.fg.startsWith("#"))).toBe(true);
    });
  });

  it("handles interactive keyboard input and double-Escape clear round-tripping through qd and Tea", async () => {
    await withPilot({ cols: 100, rows: 30 }, async ({ terminal }) => {
      await terminal.getByText("All checks passed").expect();

      await terminal.type("fix the build");
      await terminal.getByText("fix the build").expect();

      await terminal.press("Escape");
      await terminal.press("Escape");
      await terminal.getByText("fix the build").expect({ not: true });
    });
  });

  it("applies live ui_slots deltas natively through qd ui_slot.rs and clears them atomically on rewind", async () => {
    await withPilot({ cols: 100, rows: 30 }, async ({ terminal, sessionId, postSlots }) => {
      await terminal.getByText("main").expect();
      await terminal.getByText("ready").expect();

      const statusRow = makeSlotRow(sessionId, "statusline_left", "core", {
        type: "text",
        content: `slot-branch${STATUSLINE_NOTE_SEP}deploying`,
      });
      const headerRow = makeSlotRow(sessionId, "session_header", "banner", {
        type: "stack",
        direction: "horizontal",
        gap: "tight",
        children: [
          { type: "badge", label: "Session", tone: "success" },
          { type: "key_value", key: "env", value: "pilot", tone: "info" },
        ],
      });
      const goalRow = makeSlotRow(sessionId, "turn_progress", "goal", {
        type: "stack",
        direction: "vertical",
        children: [
          { type: "progress", label: "Build", current: 3, total: 6, status: "active" },
          {
            type: "stack",
            direction: "horizontal",
            gap: "tight",
            children: [
              { type: "status_item", label: "Goal", status: "active", detail: "Ship pilot" },
              { type: "badge", label: "beta", tone: "info" },
            ],
          },
        ],
      });
      const tasksRow = makeSlotRow(sessionId, "turn_progress", "tasks", {
        type: "list",
        items: [{ type: "status_item", label: "Wire PTY", status: "active" }],
      });
      const sidebarRow = makeSlotRow(sessionId, "sidebar_panel", "metrics", {
        type: "key_value",
        key: "queue",
        value: "0 idle",
      });
      const inlineRow = makeSlotRow(sessionId, "transcript_inline", "summary", {
        type: "badge",
        label: "Verified",
        tone: "success",
      });

      await postSlots({ upserts: [statusRow, headerRow, goalRow, tasksRow, sidebarRow, inlineRow] });
      await terminal.getByText("slot-branch").expect();
      await terminal.getByText("deploying").expect();
      await terminal.getByText("[Session] env: pilot").expect();
      await terminal.getByText("◐ Build [██████░░░░░░] 3/6").expect();
      await terminal.getByText("◐ Goal · Ship pilot [beta]").expect();
      await terminal.getByText("• ◐ Wire PTY").expect();
      await terminal.getByText("queue: 0 idle").expect();
      await terminal.getByText("[Verified]").expect();

      // In-place progress update flows via paint_patch splice/replace into qd ui_slot.rs.
      const updatedGoalRow = makeSlotRow(
        sessionId,
        "turn_progress",
        "goal",
        {
          type: "stack",
          direction: "vertical",
          children: [
            { type: "progress", label: "Build", current: 6, total: 6, status: "completed" },
            {
              type: "stack",
              direction: "horizontal",
              gap: "tight",
              children: [
                { type: "status_item", label: "Goal", status: "completed", detail: "Ship pilot" },
                { type: "badge", label: "beta", tone: "info" },
              ],
            },
          ],
        },
        2,
      );
      await postSlots({ upserts: [updatedGoalRow] });
      await terminal.getByText("✓ Build [████████████] 6/6").expect();
      await terminal.getByText("• ◐ Wire PTY").expect();

      await postSlots({
        deletes: [statusRow.id, headerRow.id, goalRow.id, tasksRow.id, sidebarRow.id, inlineRow.id],
      });
      await terminal.getByText("slot-branch").expect({ not: true });
      await terminal.getByText("[Session]").expect({ not: true });
      await terminal.getByText("Build [").expect({ not: true });
      await terminal.getByText("Ship pilot").expect({ not: true });
      await terminal.getByText("Wire PTY").expect({ not: true });
      await terminal.getByText("queue: 0 idle").expect({ not: true });
      await terminal.getByText("[Verified]").expect({ not: true });
      await terminal.getByText("main").expect();
      await terminal.getByText("ready").expect();
    });
  });

  it("relayouts on real PTY resize (SIGWINCH), exits cleanly with code 0, and leaves alt-screen", async () => {
    await withPilot({ cols: 100, rows: 30 }, async ({ terminal, shutdown }) => {
      await terminal.getByText("All checks passed").expect();
      expect(await terminal.getModes()).toMatchObject({ alternate_screen: true });

      await terminal.resize(72, 22);
      expect(await terminal.getSize()).toEqual({ cols: 72, rows: 22 });
      await terminal.getByText("All checks passed").expect();
      await terminal.getByText("main").expect();

      await shutdown();
      await terminal.waitExit();
      const state = await terminal.state();
      expect(state.exited).toBe(0);
      expect(state.modes.alternate_screen).toBe(false);
    });
  });

  it("exits cleanly with code 0 and leaves alt-screen on double Ctrl+C without EPIPE", async () => {
    await withPilot({ cols: 100, rows: 30 }, async ({ terminal }) => {
      await terminal.getByText("All checks passed").expect();
      expect(await terminal.getModes()).toMatchObject({ alternate_screen: true });

      await terminal.press("Control+c");
      await terminal.press("Control+c");

      await terminal.waitExit();
      const state = await terminal.state();
      expect(state.exited).toBe(0);
      expect(state.modes.alternate_screen).toBe(false);
    });
  });

  it("captures a valid non-empty visual screenshot artifact to tmpdir", async () => {
    await withPilot({ cols: 100, rows: 30 }, async ({ terminal, tmpDir }) => {
      await terminal.getByText("All checks passed").expect();
      await terminal.getByText("main").expect();

      const pngPath = path.join(tmpDir, "tui-pilot.png");
      const saved = await terminal.screenshot(pngPath);
      expect(saved).toBe(pngPath);

      const info = await stat(pngPath);
      expect(info.size).toBeGreaterThan(0);

      const bytes = await readFile(pngPath);
      const isPng = bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
      const isSvg = bytes.subarray(0, 64).toString("utf8").trimStart().startsWith("<svg");
      expect(isPng || isSvg).toBe(true);
    });
  });
});
