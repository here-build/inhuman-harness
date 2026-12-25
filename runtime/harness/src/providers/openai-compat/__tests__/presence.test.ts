/**
 * PSL registrable domain resolution via `tldts` (#15).
 */
import { describe, expect, it } from "vitest";

import { domainFromBaseUrl, nameFromBaseUrl } from "../presence.js";

describe("domainFromBaseUrl / nameFromBaseUrl (#15)", () => {
  it("resolves private-suffix cloud domains, multi-part ccTLDs, punycode, single-label hosts, and IP literals", () => {
    expect(domainFromBaseUrl("https://api.foo.workers.dev/v1")).toBe("foo.workers.dev");
    expect(domainFromBaseUrl("https://sub.ec2-1-2-3-4.us-east-1.compute.amazonaws.com/v1")).toBe(
      "ec2-1-2-3-4.us-east-1.compute.amazonaws.com",
    );
    expect(domainFromBaseUrl("https://v1.api.example.co.uk/v1")).toBe("example.co.uk");
    expect(domainFromBaseUrl("https://llm.app.github.io/v1")).toBe("app.github.io");
    expect(domainFromBaseUrl("https://sub.xn--bcher-kva.de/v1")).toBe("xn--bcher-kva.de");
    expect(domainFromBaseUrl("http://ollama:11434/v1")).toBe("ollama");
    expect(domainFromBaseUrl("http://192.168.1.50:8080/v1")).toBe("192.168.1.50");
    expect(domainFromBaseUrl("http://[::1]:1234/v1")).toBe("::1:1234");
    expect(domainFromBaseUrl("http://[::1]/v1")).toBe("::1");
    expect(domainFromBaseUrl("http://localhost:1234/v1")).toBe("localhost:1234");
    expect(nameFromBaseUrl("https://proxy.my-app.workers.dev/v1")).toBe("my-app.workers.dev");
  });
});
