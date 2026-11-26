// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { resolverWords } from "@inhuman.tools/harness-model/session";
import { within } from "storybook/test";
import { describe, expect, it, vi } from "vitest";

import { kernel as storyKernel, StoryDial } from "../../__stories__/world.js";
import { DialProvider } from "../../client/context.js";
import { ExplainResult, PermissionsBody, PermissionsPanel } from "../permissions-panel.js";
import {
  cellText,
  explain,
  explainLines,
  expiryText,
  parseProbe,
  partitionStoredGrants,
  permissionsFromState,
  permissionsView,
  revokeGrantRow,
  type PermissionsData,
} from "../permissions-view.js";

const NOW = Date.UTC(2026, 9, 25);
const row = (over: Record<string, unknown>) => ({
  id: "g1",
  scope: "project",
  scopeKey: "/p",
  subject: { kind: "tool", name: "x" },
  createdAtMs: NOW - 86_400_000,
  expiresAtMs: NOW + 6 * 86_400_000,
  source: "prompt",
  label: "tool x",
  ...over,
});

const data = (over: Partial<PermissionsData> = {}): PermissionsData => ({
  mode: "auto",
  layers: {
    user: JSON.stringify({
      auto: { classes: { publish: { ask: "deny" } } },
      acknowledge: [{ match: { mcp: "gmail", tool: "send_email" }, why: "emails leave the company" }],
    }),
    project: "",
    session: "",
  },
  warnings: [],
  grants: [row({}) as never],
  acks: [row({ id: "a1", kind: "ack", scope: "session", expiresAtMs: null, label: "gmail · send_email" }) as never],
  nowMs: NOW,
  ...over,
});

describe("cell wording", () => {
  it("spells out what a judge no and a judge failure fall to", () => {
    const judge = (onDeny: "human" | "deny", onFail: "human" | "deny") =>
      ({ kind: "judge", params: {}, onDeny, onFail }) as never;
    expect(cellText(judge("deny", "human"))).toBe("judge · no: deny · fails: ask you");
    expect(cellText(judge("human", "human"))).toBe("judge, else ask you");
    expect(resolverWords(judge("deny", "human")).full).toBe("Judge · if it says no: deny · if it fails: ask you");
    expect(cellText({ kind: "human" })).toBe("ask you");
  });
});

describe("permissionsView", () => {
  it("resolves every class for ask and soft-deny with its layer", () => {
    const view = permissionsView(data());
    expect(view.mode).toBe("auto");
    expect(view.classes.length).toBeGreaterThan(15);
    const publish = view.classes.find((c) => c.id === "publish")!;
    expect(publish.ask).toMatchObject({ kind: "deny", layer: "user" });
    const other = view.classes.find((c) => c.id === "workspace-write")!;
    expect(other.cluster).toBe("write");
    expect(other.ask.layer).toBe("dist");
    expect(view.classes.find((c) => c.id === "mcp-action")!.cluster).toBe("mcp");
  });

  it("lists the flags in force with their layer", () => {
    expect(permissionsView(data()).flags).toEqual([
      { label: "gmail · send_email", why: "emails leave the company", layer: "user" },
    ]);
  });

  it("shows expiry and revocability of stored rows", () => {
    const view = permissionsView(data());
    expect(view.grants[0]).toMatchObject({
      scope: "project",
      expires: "in 6 days",
      revocable: true,
      created: "2026-10-24",
    });
    expect(view.acks[0]).toMatchObject({ kind: "ack", expires: "until the session ends" });
    const file = permissionsView(data({ grants: [row({ source: "settings", expiresAtMs: null }) as never] }));
    expect(file.grants[0]).toMatchObject({ expires: "no expiry", revocable: false });
    expect(expiryText({ scope: "global", expiresAtMs: NOW - 1 }, NOW)).toBe("expired");
    expect(expiryText({ scope: "global", expiresAtMs: NOW + 2 * 3_600_000 }, NOW)).toBe("in 2 h");
  });

  it("paints modes, badges, rows and a revoke button", () => {
    const html = renderToStaticMarkup(
      createElement(PermissionsBody, { view: permissionsView(data()), busy: false, onRevoke: () => undefined }),
    );
    expect(html).toContain('permissions-mode">auto');
    expect(html).toContain('data-layer="user"');
    expect(html).toContain('data-layer="dist"');
    expect(html).toContain("in 6 days");
    expect(html).toContain("Revoke tool x");
    expect(html).toContain("emails leave the company");
  });
});

describe("revokeGrantRow", () => {
  it("calls control.grants.revoke and returns whether a grant was revoked", async () => {
    const revoke = vi.fn(async () => ({ revoked: true }));
    expect(await revokeGrantRow({ revoke }, "a1")).toBe(true);
    expect(revoke).toHaveBeenCalledWith({ grantId: "a1" });
    expect(await revokeGrantRow({ revoke: async () => ({ revoked: false }) }, "a1")).toBe(false);
  });
});

describe("permissionsFromState", () => {
  it("reads layers from synced roots/rows and partitions grants and acks by scope", () => {
    const subject = JSON.stringify({ kind: "tool", name: "x" });
    const loaded = permissionsFromState({
      mode: "manual",
      kernelAuthorizationJson: JSON.stringify({ auto: { classes: {} } }),
      session: {
        sessionId: "s1",
        path: "/p",
        authorizationUserJson: "{}",
        authorizationProjectJson: '{"manual":{}}',
        authorizationOverlayJson: '{"auto":{}}',
        agent: { spec: { name: "helper" } },
      },
      projectRow: {
        projectId: "proj-1",
        workspacePath: "/p",
        repoAuthorizationJson: "{}",
        policyWarningsJson: JSON.stringify(["project warning"]),
      },
      kernelMeta: { policyWarningsJson: JSON.stringify(["kernel warning"]) },
      grantRows: [
        {
          id: "g-proj",
          kernelId: "local",
          kind: "grant",
          scope: "project",
          scopeKey: "/p",
          sessionId: null,
          subjectJson: subject,
          label: "tool x",
          source: "prompt",
          createdAtMs: NOW,
          expiresAtMs: null,
        },
        {
          id: "a-sess",
          kernelId: "local",
          kind: "ack",
          scope: "session",
          scopeKey: "s1",
          sessionId: "s1",
          subjectJson: subject,
          label: "ack x",
          source: "prompt",
          createdAtMs: NOW,
          expiresAtMs: null,
        },
        {
          id: "g-other-session",
          kernelId: "local",
          kind: "grant",
          scope: "session",
          scopeKey: "s-other",
          sessionId: "s-other",
          subjectJson: subject,
          label: "other session",
          source: "prompt",
          createdAtMs: NOW,
          expiresAtMs: null,
        },
      ],
      nowMs: NOW,
    });
    expect(loaded).toMatchObject({
      mode: "manual",
      layers: { user: "{}", project: '{"manual":{}}', session: '{"auto":{}}' },
      warnings: ["kernel warning", "project warning"],
    });
    expect(loaded.grants.map((g) => g.id)).toEqual(["g-proj"]);
    expect(loaded.acks.map((a) => a.id)).toEqual(["a-sess"]);
  });

  it("skips malformed grant JSON rows and falls back to defaults without a session", () => {
    const partitioned = partitionStoredGrants(
      [
        {
          id: "bad-json",
          kernelId: "local",
          kind: "grant",
          scope: "global",
          scopeKey: "",
          sessionId: null,
          subjectJson: "{not-json",
          label: "bad",
          source: "prompt",
          createdAtMs: NOW,
          expiresAtMs: null,
        },
      ],
      { sessionId: null, projectId: null, projectPath: null, botName: null },
    );
    expect(partitioned).toEqual({ grants: [], acks: [] });
    const fallback = permissionsFromState({ mode: undefined, grantRows: [], nowMs: NOW });
    expect(fallback.mode).toBe("auto");
    expect(fallback.warnings).toEqual([]);
  });
});

describe("explain", () => {
  it("reads a command, a path and an mcp tool", () => {
    expect(parseProbe("git push origin main")).toEqual({ kind: "shell", command: "git push origin main" });
    expect(parseProbe("~/.ssh/config")).toEqual({ kind: "path", cluster: "write", path: "~/.ssh/config" });
    expect(parseProbe("read:/etc/hosts")).toEqual({ kind: "path", cluster: "read", path: "/etc/hosts" });
    expect(parseProbe("mcp:gmail/send_email")).toEqual({ kind: "mcp", server: "gmail", tool: "send_email" });
    expect(parseProbe("  ")).toBeNull();
  });

  it("asks runtime.policy.explain and shows outcome, reason and ack", async () => {
    const reply = {
      outcome: "prompts-you" as const,
      reason: "gmail.send_email needs your acknowledgement.",
      tier: "allow" as const,
      classes: [],
      votes: [],
      grantable: [],
      resolver: null,
      grant: null,
      ack: { flags: [{ label: "gmail · send_email", why: "emails leave", layer: "user" as const }], satisfiedBy: null },
    };
    const policyExplain = vi.fn(async () => reply);
    const lines = await explain({ explain: policyExplain }, "s1", "mcp:gmail/send_email", "auto");
    expect(policyExplain).toHaveBeenCalledWith({
      sessionId: "s1",
      probe: { kind: "mcp", server: "gmail", tool: "send_email" },
      mode: "auto",
    });
    expect(lines).toMatchObject({
      outcome: "Asks you",
      ack: "gmail · send_email — emails leave · needs acknowledgement",
    });
    const html = renderToStaticMarkup(createElement(ExplainResult, { lines: explainLines(reply)! }));
    expect(html).toContain("needs your acknowledgement");
    expect(explainLines("nope")).toBeNull();
  });

  it("disables Explain and shows session help in PermissionsPanel without an open session", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const dial = new StoryDial({ kernel: storyKernel({ wires: [] }) });
    try {
      await act(async () => {
        root.render(
          createElement(DialProvider, {
            dial: dial.asDial,
            children: createElement(PermissionsPanel),
          }),
        );
      });
      const input = within(container).getByLabelText("Command, path or mcp:server/tool");
      const described = (input.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .map((id) => document.querySelector(`#${CSS.escape(id)}`)?.textContent ?? "")
        .join(" ");
      expect(described).toContain("Open a session to explain a call.");
      expect(within(container).getByRole<HTMLButtonElement>("button", { name: "Explain" }).disabled).toBe(true);
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      dial.kernel?.destroy();
      vi.unstubAllGlobals();
    }
  });
});
