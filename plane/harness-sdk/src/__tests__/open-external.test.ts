import { afterEach, describe, expect, it, vi } from "vitest";

describe("openExternalUrl", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("ignores non-http(s) URLs without spawning", async () => {
    const spawn = vi.fn();
    vi.doMock("node:child_process", () => ({ spawn }));

    const { openExternalUrl } = await import("../open-external.js");
    openExternalUrl("file:///etc/passwd");
    openExternalUrl("javascript:alert(1)");
    openExternalUrl("   ");

    expect(spawn).not.toHaveBeenCalled();
  });

  it("attaches an error handler before unref so ENOENT never surfaces as unhandled", async () => {
    const events = new Map<string, Array<(err: Error) => void>>();
    const child = {
      once(event: string, listener: (err: Error) => void) {
        const list = events.get(event) ?? [];
        list.push(listener);
        events.set(event, list);
        return child;
      },
      emit(event: string, err: Error) {
        const listeners = events.get(event) ?? [];
        events.delete(event);
        for (const fn of listeners) fn(err);
      },
      listenerCount: (event: string) => (events.get(event) ?? []).length,
      unref: vi.fn(),
    };
    const spawn = vi.fn(() => child);
    vi.doMock("node:child_process", () => ({ spawn }));

    const { openExternalUrl } = await import("../open-external.js");
    openExternalUrl("  https://example.com/auth  ");

    expect(spawn).toHaveBeenCalledTimes(1);
    const args = spawn.mock.calls[0] as unknown[] | undefined;
    expect(args?.[1]).toContain("https://example.com/auth");
    expect(child.unref).toHaveBeenCalledTimes(1);
    expect(child.listenerCount("error")).toBe(1);
    expect(() => child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }))).not.toThrow();
    expect(child.listenerCount("error")).toBe(0);
  });
});
