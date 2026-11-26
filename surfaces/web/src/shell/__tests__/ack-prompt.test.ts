import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AckBlock } from "@inhuman.tools/harness-ui";
import { describe, expect, it } from "vitest";

import { ackCopy, approvalDecisionPayload, choiceByKey, promptKind, storeChoices, ttlText } from "../ack-prompt.js";

const SEND = { kind: "mcp", server: "gmail", tool: "send_email" } as const;
const ANY = { kind: "mcp", server: "gmail" } as const;
const options = [
  { subject: SEND, label: "gmail · send_email" },
  { subject: ANY, label: "gmail · every tool" },
];

describe("promptKind", () => {
  it("tells an ack-only, a combined and an ordinary prompt apart", () => {
    expect(promptKind({ ackPending: true, baseLicenseDetail: { decision: true } })).toBe("ack");
    expect(promptKind({ ackPending: true, baseLicenseDetail: { decision: null } })).toBe("ask+ack");
    expect(promptKind({ ackPending: true, baseLicenseDetail: { decision: false } })).toBe("ask+ack");
    expect(promptKind({ ackPending: false, baseLicenseDetail: { decision: null } })).toBe("ask");
  });
});

describe("storeChoices", () => {
  it("offers each subject at session, project and global with the ttl", () => {
    const choices = storeChoices(options, { bot: false });
    expect(choices).toHaveLength(6);
    expect(choices.map((c) => c.scope)).toEqual(["session", "project", "global", "session", "project", "global"]);
    expect(choices[0]!.text).toBe("gmail · send_email · this session");
    expect(choices[1]!.ttl).toBe("7 days");
    expect(choices[1]!.text).toContain("this project · 7 days");
  });

  it("adds bot scope only for a bot", () => {
    const choices = storeChoices(options.slice(0, 1), { bot: true });
    expect(choices.map((c) => c.scope)).toEqual(["session", "project", "bot", "global"]);
  });

  it("offers nothing without options and finds a choice by key", () => {
    expect(storeChoices([], { bot: true })).toEqual([]);
    const choices = storeChoices(options, { bot: false });
    expect(choiceByKey(choices, "1:project")?.subject).toEqual(ANY);
    expect(choiceByKey(choices, "")).toBeNull();
  });

  it("words ttls", () => {
    expect(ttlText(null)).toBe("this session");
    expect(ttlText("1d")).toBe("1 day");
    expect(ttlText("7d")).toBe("7 days");
  });
});

describe("approvalDecisionPayload", () => {
  const base = { sessionId: "s1", approvalId: "j1" };
  const remember = storeChoices(options, { bot: false })[1]!;

  it("acknowledges an ack-only prompt over runtime.approvals.decide", () => {
    expect(approvalDecisionPayload({ ...base, kind: "ack", yes: true })).toEqual({
      sessionId: "s1",
      approvalId: "j1",
      decision: "allow",
    });
  });

  it("refuses with a comment and never stores", () => {
    expect(approvalDecisionPayload({ ...base, kind: "ack", yes: false, comment: " not now ", remember })).toEqual({
      sessionId: "s1",
      approvalId: "j1",
      decision: "deny",
      comment: "not now",
    });
  });

  it("remembers an acknowledgement with scope and subject", () => {
    expect(approvalDecisionPayload({ ...base, kind: "ack", yes: true, remember })).toEqual({
      sessionId: "s1",
      approvalId: "j1",
      decision: "allow",
      ackGrant: { scope: "project", subject: SEND },
    });
  });

  it("answers a combined prompt with ackGrant only when allowing", () => {
    expect(approvalDecisionPayload({ ...base, kind: "ask+ack", yes: true, remember })).toEqual({
      sessionId: "s1",
      approvalId: "j1",
      decision: "allow",
      ackGrant: { scope: "project", subject: SEND },
    });
    expect(approvalDecisionPayload({ ...base, kind: "ask+ack", yes: false, remember })).toEqual({
      sessionId: "s1",
      approvalId: "j1",
      decision: "deny",
    });
  });

  it("keeps the plain ask without ackGrant", () => {
    expect(approvalDecisionPayload({ ...base, kind: "ask", yes: true, remember })).toEqual({
      sessionId: "s1",
      approvalId: "j1",
      decision: "allow",
    });
  });
});

describe("copy and block", () => {
  it("says the call is allowed but needs acknowledgement", () => {
    const copy = ackCopy("ack", false);
    expect(copy.lede).toContain("allows this call");
    expect([copy.yes, copy.no]).toEqual(["Acknowledge", "Refuse"]);
    expect(ackCopy("ask+ack", true).lede).toContain("every time");
    expect(ackCopy("ask", false).yes).toBe("Allow");
  });

  it("renders flag labels, why, and the remember choices as escaped text", () => {
    const html = renderToStaticMarkup(
      createElement(AckBlock, {
        flags: [{ label: "gmail · send_email", why: "emails <b>leave</b> the company" }],
        choices: storeChoices(options, { bot: false }),
        remember: "0:global",
        disabled: false,
        onRemember: () => undefined,
      }),
    );
    expect(html).toContain("gmail · send_email");
    expect(html).toContain("emails &lt;b&gt;leave&lt;/b&gt; the company");
    expect(html).toContain("Just this once");
    expect(html).toContain("everywhere · 7 days");
    expect(html).toContain('<option value="0:global" selected');
  });
});
