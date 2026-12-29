import { ConnectionSpec, DriverSpec } from "@inhuman.tools/harness-model/expectations";
import { mcpToolRefKey } from "@inhuman.tools/harness-model";
import { describe, expect, it } from "vitest";

import { hydrateMcpAlwaysAllows, mcpSessionPersistAllows, mcpSessionPersistDenies } from "../persist.js";

describe("MCP persist bag", () => {
  it("allowlist/blocklist/alwaysAllow lockstep with reflect", () => {
    const allow = { [mcpToolRefKey("github", "get_issue")]: "session" };
    const block = {
      [mcpToolRefKey("github", "merge_pull_request")]: "session",
    };
    expect({
      allow: {
        stem: mcpSessionPersistAllows("github", "get_issue", allow),
        alwaysVeto: mcpSessionPersistAllows("github", "merge_pull_request", {
          [mcpToolRefKey("github", "merge_pull_request")]: "always",
        }),
        empty: mcpSessionPersistAllows("github", "get_issue", {}),
        blocked: mcpSessionPersistAllows("github", "get_issue", allow, {
          [mcpToolRefKey("github", "get_issue")]: "session",
        }),
      },
      deny: {
        hit: mcpSessionPersistDenies("github", "merge_pull_request", block),
        miss: mcpSessionPersistDenies("github", "get_issue", block),
      },
    }).toEqual({
      allow: { stem: true, alwaysVeto: false, empty: false, blocked: false },
      deny: { hit: true, miss: false },
    });

    const allowlist: Record<string, string> = {};
    const github = new ConnectionSpec({
      driver: new DriverSpec({ abilityClaim: ["mcp"] }),
      name: "github",
    });
    github.configuration = { alwaysAllow: ["get_issue", "list_issues"] };
    hydrateMcpAlwaysAllows(allowlist, { github });

    expect(allowlist).toEqual({
      [mcpToolRefKey("github", "get_issue")]: "always",
      [mcpToolRefKey("github", "list_issues")]: "always",
    });
  });
});
