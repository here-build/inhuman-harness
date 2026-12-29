import { expect, it } from "vitest";

import { blobMimeOf, isTextBytes } from "../media.js";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);

it("recognizes valid UTF-8 (including byte-order marks and subarray views) as text", () => {
  const withMark = Buffer.concat([bytes(0xef, 0xbb, 0xbf), Buffer.from("héllo\n", "utf8")]);
  const backing = Buffer.from("xxHELLOyy", "utf8");
  expect({
    plain: isTextBytes(Buffer.from("line one\nline two\n", "utf8")),
    accented: isTextBytes(Buffer.from("héllo 😀", "utf8")),
    empty: isTextBytes(new Uint8Array(0)),
    mark: isTextBytes(withMark),
    view: isTextBytes(backing.subarray(2, 7)),
  }).toEqual({ plain: true, accented: true, empty: true, mark: true, view: true });
});

it("does not recognize NUL bytes or invalid sequences as text", () => {
  expect({
    nul: isTextBytes(bytes(0x61, 0, 0x62)),
    lone: isTextBytes(bytes(0x61, 0xff, 0x62)),
    truncated: isTextBytes(bytes(0xe2, 0x82)),
    surrogate: isTextBytes(bytes(0xed, 0xa0, 0x80)),
  }).toEqual({ nul: false, lone: false, truncated: false, surrogate: false });
});

it("names a body text/plain when it is text and octet-stream otherwise", () => {
  expect({
    text: blobMimeOf(Buffer.from("ok", "utf8")),
    binary: blobMimeOf(bytes(0x89, 0x50, 0x4e, 0x47, 0, 1, 2)),
  }).toEqual({ text: "text/plain", binary: "application/octet-stream" });
});
