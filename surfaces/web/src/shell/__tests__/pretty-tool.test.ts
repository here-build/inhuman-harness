import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FileMutateToolJob,
  MCPToolJob,
  McpToolExpectation,
  SessionDocument,
  SessionRoot,
  SessionSystemPrompt,
  SessionTurn,
  SystemToolJob,
} from "@inhuman.tools/harness-model";
import { Tape } from "@inhuman.tools/harness-transcript";
import { afterEach, describe, expect, it } from "vitest";

import { worldOf } from "../../__stories__/world.js";
import { DialProvider } from "../../client/context.js";
import { FilePreviewProvider } from "../file-sidebar.js";

const docsToDestroy: SessionDocument[] = [];

afterEach(() => {
  while (docsToDestroy.length > 0) {
    docsToDestroy.pop()?.destroy();
  }
});

describe("Web DialProvider pretty-mcp integration", () => {
  it("renders Playwright MCP and covered toolkit calls via pretty-mcp while keeping native diffs, reads, and shell intact", async () => {
    const read = new SystemToolJob({
      toolCallId: "rd-1",
      name: "read_file",
      argsJson: JSON.stringify({ path: "src/app.tsx" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "export const ok = true;\n" }),
    });
    const clickLive = new MCPToolJob({
      toolCallId: "pw-1",
      name: "mcp__playwright__browser_click",
      connectionKey: "playwright",
      serverToolName: "browser_click",
      argsJson: JSON.stringify({ target: "btn-1", element: "Submit" }),
      expectation: new McpToolExpectation({ connectionId: "playwright", serverToolName: "browser_click" }),
    });
    const search = new SystemToolJob({
      toolCallId: "ws-1",
      name: "web_search",
      argsJson: JSON.stringify({ query: "zod fromJSONSchema" }),
      completed: true,
      outcomeJson: JSON.stringify({
        ok: true,
        value: {
          results: [{ title: "Zod v4", url: "https://zod.dev", snippet: "JSON Schema interop" }],
        },
      }),
    });
    const edit = new FileMutateToolJob({
      toolCallId: "ed-1",
      name: "edit_file",
      argsJson: JSON.stringify({ path: "src/app.tsx", old_string: "false", new_string: "true" }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true }),
    });
    const fallbackMcp = new MCPToolJob({
      toolCallId: "gh-1",
      name: "mcp__github__issue_read",
      connectionKey: "github",
      serverToolName: "issue_read",
      argsJson: JSON.stringify({ issue_number: 7 }),
      completed: true,
      outcomeJson: JSON.stringify({ ok: true, text: "Issue 7" }),
      expectation: new McpToolExpectation({ connectionId: "github", serverToolName: "issue_read" }),
    });

    const turn = new SessionTurn({
      turnTail: new SessionSystemPrompt(),
      queue: [],
      doneWork: [read, clickLive, search, edit, fallbackMcp],
      reducerExited: true,
    });
    for (const chunk of turn.doneWork) turn.pushChild(chunk);
    const root = new SessionRoot({ sessionId: "sess-web-pretty", path: "/workspace" });
    root.head = turn;
    const doc = SessionDocument.bootstrap(root);
    docsToDestroy.push(doc);

    const dial = worldOf([doc]);
    await dial.follow({ kind: "session", sessionId: root.sessionId });

    try {
      const html = renderToStaticMarkup(
        createElement(DialProvider, {
          dial: dial.asDial,
          children: createElement(FilePreviewProvider, { resetKey: root.sessionId }, createElement(Tape)),
        }),
      );

      expect(html).toContain("Reading ");
      expect(html).toContain("src/app.tsx");
      expect(html).toContain("Playwright · click <strong>Submit</strong>");
      expect(html).toContain("searched <strong>zod fromJSONSchema</strong>");
      expect(html).toContain("https://zod.dev");
      expect(html).toContain('class="diff"');
      expect(html).toContain("GitHub · issue read");
    } finally {
      for (const project of dial.projects.values()) project.destroy();
      dial.kernel?.destroy();
    }
  });
});
