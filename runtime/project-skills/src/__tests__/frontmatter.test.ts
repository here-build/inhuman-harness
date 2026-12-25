import { describe, expect, it } from "vitest";

import { splitFrontmatter } from "../frontmatter.js";

describe("splitFrontmatter", () => {
  it("parses LF, CRLF, BOM, EOF-closed, and empty frontmatter", () => {
    expect(splitFrontmatter("---\nname: review\n---\nBody\n")).toEqual({
      status: "ok",
      head: { name: "review" },
      body: "Body\n",
    });
    expect(splitFrontmatter("\uFEFF---\r\nname: review\r\n---\r\n\r\nBody\r\n")).toEqual({
      status: "ok",
      head: { name: "review" },
      body: "\r\nBody\r\n",
    });
    expect(splitFrontmatter("---\nname: review\n---")).toEqual({
      status: "ok",
      head: { name: "review" },
      body: "",
    });
    expect(splitFrontmatter("---\r\n---\r\nBody")).toEqual({
      status: "ok",
      head: {},
      body: "Body",
    });
  });

  it("ignores non-fence leading lines and distinguishes fence/YAML failures", () => {
    expect(splitFrontmatter("Plain body")).toEqual({ status: "missing", body: "Plain body" });
    expect(splitFrontmatter("---not-a-fence\n---\nBody")).toEqual({
      status: "missing",
      body: "---not-a-fence\n---\nBody",
    });
    expect(splitFrontmatter("---")).toEqual({ status: "unterminated", body: "---" });
    expect(splitFrontmatter("---\nname: review\nBody")).toEqual({
      status: "unterminated",
      body: "---\nname: review\nBody",
    });
    expect(splitFrontmatter("---\n42\n---\nBody")).toEqual({ status: "non-map", body: "Body" });
    expect(splitFrontmatter("---\n- a\n---\nBody")).toEqual({ status: "non-map", body: "Body" });
    const bad = splitFrontmatter("---\nfoo: [unclosed\n---\nBody");
    expect(bad.status).toBe("invalid-yaml");
    if (bad.status === "invalid-yaml") {
      expect(bad.error).toBeInstanceOf(Error);
      expect(bad.body).toBe("Body");
    }
  });
});
