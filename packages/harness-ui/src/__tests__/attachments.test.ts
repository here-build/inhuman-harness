import { describe, expect, it, vi } from "vitest";

import {
  bytesToBase64,
  draftFromStored,
  loadStoredVisual,
  sessionVisualAssetUrl,
  turnVisualPayload,
  type VisualIdentity,
} from "../index.js";

const IDENTITY: VisualIdentity = {
  id: "vis-1",
  mime: "image/png",
  width: 12,
  height: 8,
  resizedFrom: { width: 24, height: 16 },
  sourcePath: "https://cdn.example/untrusted.png",
};

describe("HTTP session visual assets", () => {
  it("builds canonical /assets/sessions/:sessionId/visuals/:visualId URLs", () => {
    expect(sessionVisualAssetUrl("sess/1", "vis/a", "http://127.0.0.1:4321/")).toBe(
      "http://127.0.0.1:4321/assets/sessions/sess%2F1/visuals/vis%2Fa",
    );
    expect(sessionVisualAssetUrl("s1", "vis-1")).toBe("/assets/sessions/s1/visuals/vis-1");
  });

  it("loads stored visuals over HTTP GET without fetching identity.sourcePath and converts to DraftPicture/TurnVisualInput", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];
    const pngBytes = new Uint8Array([104, 101, 108, 108, 111]);
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      requests.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
      return new Response(pngBytes, {
        status: 200,
        headers: { "content-type": "image/png; charset=binary" },
      });
    });

    const stored = await loadStoredVisual(IDENTITY, {
      baseUrl: "http://127.0.0.1:4100",
      sessionId: () => "sess-1",
      fetch: fetchMock,
      headers: () => ({ authorization: "Bearer tok" }),
    });

    expect(requests).toEqual([
      {
        url: "http://127.0.0.1:4100/assets/sessions/sess-1/visuals/vis-1",
        method: "GET",
        auth: "Bearer tok",
      },
    ]);
    expect(stored).toEqual({
      ...IDENTITY,
      mime: "image/png",
      bytesBase64: bytesToBase64(pngBytes),
    });

    const draft = draftFromStored(stored!);
    expect(turnVisualPayload([draft])).toEqual([
      {
        mime: "image/png",
        bytesBase64: bytesToBase64(pngBytes),
        sourcePath: "https://cdn.example/untrusted.png",
      },
    ]);
  });

  it("rejects non-ok, non-image content types, empty payloads, and missing session ids", async () => {
    const htmlFetch = vi.fn(
      async () => new Response("<html>spa</html>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    const notFoundFetch = vi.fn(async () => new Response("missing", { status: 404 }));

    expect(await loadStoredVisual(IDENTITY, { sessionId: "s1", fetch: htmlFetch })).toBeNull();
    expect(await loadStoredVisual(IDENTITY, { sessionId: "s1", fetch: notFoundFetch })).toBeNull();
    expect(await loadStoredVisual(IDENTITY, { sessionId: "   ", fetch: htmlFetch })).toBeNull();
    expect(
      await loadStoredVisual(IDENTITY, {
        sessionId: "s1",
        loadVisual: async () => new Uint8Array([1, 2, 3]),
      }),
    ).toMatchObject({ id: "vis-1", bytesBase64: bytesToBase64(new Uint8Array([1, 2, 3])) });
  });
});
