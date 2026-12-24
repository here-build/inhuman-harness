import { describe, expect, it } from "vitest";

import { AGENT_COMMS_ENTRIES, NAMED_AGENTS_PLUGIN_NAME, peelAgentCallArgs } from "../index.js";

describe("plugin-named-agents", () => {
  it("exposes projection-only comms entries under named-agents", () => {
    expect({
      pluginName: NAMED_AGENTS_PLUGIN_NAME,
      entries: AGENT_COMMS_ENTRIES.map((entry) => ({
        wireName: entry.wireName,
        representation: entry.representation,
        hasExecute: entry.execute !== undefined,
        pluginName: entry.source.kind === "pack" ? entry.source.pluginName : undefined,
      })),
    }).toEqual({
      pluginName: "named-agents",
      entries: [
        { wireName: "agent__respond", representation: "tool", hasExecute: false, pluginName: "named-agents" },
        { wireName: "agent__void", representation: "symbol", hasExecute: false, pluginName: "named-agents" },
        { wireName: "agent__notify", representation: "symbol", hasExecute: false, pluginName: "named-agents" },
        { wireName: "agent__message", representation: "symbol", hasExecute: false, pluginName: "named-agents" },
        { wireName: "agent__send", representation: "symbol", hasExecute: false, pluginName: "named-agents" },
        { wireName: "agent__ask", representation: "symbol", hasExecute: false, pluginName: "named-agents" },
      ],
    });
  });

  it("peelAgentCallArgs strips ask flags from the message bag", () => {
    const peeled = peelAgentCallArgs(
      JSON.stringify({
        spec: "echo",
        message: "hi",
        oneShot: true,
        readonly: true,
      }),
    );
    expect({
      oneShot: peeled.oneShot,
      readonly: peeled.readonly,
      dump: JSON.parse(peeled.argsJson),
      defaultOneShot: peelAgentCallArgs(JSON.stringify({ spec: "echo", message: "hi" })).oneShot,
    }).toEqual({
      oneShot: true,
      readonly: true,
      dump: { spec: "echo", message: "hi" },
      defaultOneShot: false,
    });
  });
});
