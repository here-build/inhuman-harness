import { describe, expect, it } from "vitest";

import { repairFinish } from "../finish.js";

describe("repairFinish", () => {
  it("preserves aborted even when toolsFound", () => {
    expect(repairFinish("repair", "aborted", true)).toBe("aborted");
    expect(repairFinish("repair", "cancelled", true)).toBe("aborted");
    expect(repairFinish("repair", "abort", true)).toBe("aborted");
  });

  it("preserves length / error / content_filter with tools", () => {
    expect(repairFinish("repair", "length", true)).toBe("length");
    expect(repairFinish("repair", "error", true)).toBe("error");
    expect(repairFinish("repair", "content_filter", true)).toBe("content_filter");
  });

  it("still promotes stop → tool_calls when tools found", () => {
    expect(repairFinish("repair", "stop", true)).toBe("tool_calls");
    expect(repairFinish("repair", null, true)).toBe("tool_calls");
  });

  it("maps cancelled/abort → aborted in pass/detect modes", () => {
    expect(repairFinish("pass", "cancelled", false)).toBe("aborted");
    expect(repairFinish("pass", "abort", false)).toBe("aborted");
    expect(repairFinish("detect", "aborted", false)).toBe("aborted");
  });
});
