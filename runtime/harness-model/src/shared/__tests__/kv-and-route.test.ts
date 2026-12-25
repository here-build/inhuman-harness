import { describe, expect, it } from "vitest";

import { classifierRoute } from "../classifier-route.js";
import { isSessionLocalKvKey, sessionMintKvs } from "../KeyValueStorage.js";
import { clampPermissionMode, parseAllowedPermissionModes } from "../permission-mode.js";

describe("sessionMintKvs and session-local KV keys", () => {
  it("omits operator judge keys and ephemeral session keys when minting", () => {
    const minted = sessionMintKvs(
      {
        connection: "c-chat",
        model: "m-chat",
        judgeConnection: "c-judge",
        judgeModel: "m-judge",
        context: "old-ctx",
        mode: "plan",
        theme: "dark",
      },
      {
        judgeConnection: "proj-judge",
        model: "proj-chat",
        goal: "ship",
      },
    );
    expect(minted).toEqual([
      { form: "kv-set", key: "connection", value: "c-chat" },
      { form: "kv-set", key: "model", value: "proj-chat" },
      { form: "kv-set", key: "theme", value: "dark" },
      { form: "kv-set", key: "goal", value: "ship" },
    ]);
  });

  it("identifies session-local KV keys cleanly", () => {
    expect({
      model: isSessionLocalKvKey("model"),
      connection: isSessionLocalKvKey("connection"),
      reasoningEffort: isSessionLocalKvKey("reasoningEffort"),
      mode: isSessionLocalKvKey("mode"),
      context: isSessionLocalKvKey("context"),
      theme: isSessionLocalKvKey("theme"),
      judgeConnection: isSessionLocalKvKey("judgeConnection"),
    }).toEqual({
      model: true,
      connection: true,
      reasoningEffort: true,
      mode: true,
      context: true,
      theme: false,
      judgeConnection: false,
    });
  });
});

describe("classifierRoute", () => {
  it("does not fall back to chat kvs.model when routing to a different judgeConnection with configuredModel", () => {
    const chat = { connection: "anthropic", model: "claude-sonnet-4-6" };
    expect(
      classifierRoute(chat, {
        fallback: { judgeConnection: "openrouter-judge" },
        configuredModel: () => "",
      }),
    ).toEqual({
      connection: "openrouter-judge",
      model: "",
      key: "openrouter-judge\n",
    });

    expect(
      classifierRoute(chat, {
        fallback: { judgeConnection: "anthropic" },
        configuredModel: () => "",
      }),
    ).toEqual({
      connection: "anthropic",
      model: "claude-sonnet-4-6",
      key: "anthropic\nclaude-sonnet-4-6",
    });

    expect(
      classifierRoute(chat, {
        fallback: { judgeConnection: "openrouter-judge", judgeModel: "openai/gpt-4o-mini" },
        configuredModel: () => "",
      }),
    ).toEqual({
      connection: "openrouter-judge",
      model: "openai/gpt-4o-mini",
      key: "openrouter-judge\nopenai/gpt-4o-mini",
    });
  });
});

describe("permission mode clamping", () => {
  it("parses allowed permission modes and clamps disallowed modes toward auto", () => {
    expect(parseAllowedPermissionModes("")).toBeNull();
    expect(parseAllowedPermissionModes("not json")).toBeNull();
    expect(parseAllowedPermissionModes(JSON.stringify(["manual", "auto"]))).toEqual(["manual", "auto"]);
    expect(clampPermissionMode("yolo", ["manual", "auto"])).toBe("auto");
    expect(clampPermissionMode("yolo", ["manual"])).toBe("manual");
    expect(clampPermissionMode("manual", ["manual", "auto"])).toBe("manual");
    expect(clampPermissionMode("yolo", null)).toBe("yolo");
  });
});
