import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";

import { ReactiveAwareness } from "@inhuman.tools/model";
import { reaction } from "mobx";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { createKernelTestClients } from "#harness/server/__tests__/rpc-test-helper.js";
import { KernelDaemon } from "#harness/server/daemon/kernel/KernelDaemon.js";

import { harnessFetch } from "../http-agent.js";
import { ServerOpenAiCompatDriverConnection } from "../openai-compat/register.js";
import {
  createSafeLookup,
  isBlockedIpAddress,
  matchesEgressAllowlist,
  publicHttpUrl,
  runWithEgressPolicy,
  safeFetch,
  SsrfBlockedError,
} from "../ssrf.js";

function listenTestServer(handler: RequestListener): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      const close = () =>
        new Promise<void>((_resolve) => {
          server.close(() => _resolve());
        });
      onTestFinished(close);
      resolve({ url: `http://127.0.0.1:${addr.port}`, close });
    });
  });
}

describe("SSRF egress guard (#06)", () => {
  it("blocks private/loopback/link-local/ULA/NAT64/mapped IPs while allowing normal fc*/fd* domains", () => {
    const blockedUrls = [
      "http://127.0.0.1/",
      "http://0.0.0.0/",
      "http://10.0.0.1/",
      "http://172.16.0.1/",
      "http://192.168.1.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.0.1/",
      "http://198.18.0.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]/",
      "http://[64:ff9b::7f00:1]/",
      "http://[64:ff9b:1::1]/",
      "http://[fc00::1]/",
      "http://[fd12::1]/",
      "http://[fe80::1]/",
      "http://localhost:8080/",
      "http://service.local/",
      "http://metadata.google.internal/",
      "file:///etc/passwd",
      "http://user:pass@example.com/",
    ];
    for (const url of blockedUrls) {
      expect(() => publicHttpUrl(url), url).toThrow(SsrfBlockedError);
    }

    expect(isBlockedIpAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("::ffff:7f00:1")).toBe(true);
    expect(isBlockedIpAddress("93.184.216.34")).toBe(false);

    expect(publicHttpUrl("https://fcbarcelona.com/").href).toBe("https://fcbarcelona.com/");
    expect(publicHttpUrl("https://fdroid.org/").href).toBe("https://fdroid.org/");
    expect(publicHttpUrl("https://example.com/path").href).toBe("https://example.com/path");
  });

  it("supports operator egressAllowlist for internal hostnames, wildcards, and CIDRs", () => {
    const allowlist = ["llm-gateway.internal", "*.corp.local", "10.42.0.0/16"] as const;
    expect(publicHttpUrl("https://llm-gateway.internal/v1", { allowlist }).href).toBe(
      "https://llm-gateway.internal/v1",
    );
    expect(publicHttpUrl("http://api.corp.local/v1", { allowlist }).href).toBe("http://api.corp.local/v1");
    expect(publicHttpUrl("http://10.42.1.5:8080/v1", { allowlist }).href).toBe("http://10.42.1.5:8080/v1");
    expect(matchesEgressAllowlist("api.corp.local", "10.99.0.1", allowlist)).toBe(true);

    expect(() => publicHttpUrl("http://10.99.0.1/v1", { allowlist })).toThrow(SsrfBlockedError);
    expect(() => publicHttpUrl("http://169.254.169.254/", { allowlist })).toThrow(SsrfBlockedError);
  });

  it("blocks DNS rebinding when a public hostname resolves to a private or mapped IP", async () => {
    const lookup = createSafeLookup({
      blockPrivateNetwork: true,
      lookup: (_hostname, _opts, cb) => {
        cb(null, [{ address: "127.0.0.1", family: 4 }]);
      },
    });
    const resolvedErr = await new Promise<Error | null>((resolve) => {
      lookup("nip.io", { all: true }, (err) => resolve(err));
    });
    expect(resolvedErr).toBeInstanceOf(SsrfBlockedError);

    const mappedLookup = createSafeLookup({
      blockPrivateNetwork: true,
      lookup: (_hostname, _opts, cb) => {
        cb(null, [
          { address: "93.184.216.34", family: 4 },
          { address: "::ffff:169.254.169.254", family: 6 },
        ]);
      },
    });
    const mappedErr = await new Promise<Error | null>((resolve) => {
      mappedLookup("dual-record.example", {}, (err) => resolve(err));
    });
    expect(mappedErr).toBeInstanceOf(SsrfBlockedError);

    const server = await listenTestServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    const port = new URL(server.url).port;
    await expect(
      safeFetch(`http://rebind.example.test:${port}/v1/models`, undefined, {
        blockPrivateNetwork: true,
        lookup: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]),
      }),
    ).rejects.toThrow(SsrfBlockedError);

    const allowed = await safeFetch(`http://internal.example.test:${port}/ok`, undefined, {
      blockPrivateNetwork: true,
      allowlist: ["internal.example.test"],
      lookup: (_h, _o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]),
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.text()).toBe("ok");
  });

  it("blocks redirects to private hosts and strips sensitive headers across public origins", async () => {
    const seenHeaders: Array<{ url: string; auth: string | null; apiKey: string | null }> = [];
    const baseFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenHeaders.push({
        url,
        auth: headers.get("authorization"),
        apiKey: headers.get("x-api-key"),
      });
      if (url === "https://start.example.com/private-hop") {
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:6379/" } });
      }
      if (url === "https://start.example.com/public-hop") {
        return new Response(null, { status: 302, headers: { location: "https://other.example.com/target" } });
      }
      return new Response("reached", { status: 200 });
    };

    await expect(
      safeFetch(
        "https://start.example.com/private-hop",
        { headers: { authorization: "Bearer secret", "x-api-key": "k1" } },
        { blockPrivateNetwork: true },
        { baseFetch },
      ),
    ).rejects.toThrow(SsrfBlockedError);

    const res = await safeFetch(
      "https://start.example.com/public-hop",
      { headers: { authorization: "Bearer secret", "x-api-key": "k1" } },
      { blockPrivateNetwork: true },
      { baseFetch },
    );
    expect(res.status).toBe(200);
    expect(seenHeaders.slice(1)).toEqual([
      { url: "https://start.example.com/public-hop", auth: "Bearer secret", apiKey: "k1" },
      { url: "https://other.example.com/target", auth: null, apiKey: null },
    ]);
  });

  it("disables localhost port probing on ServerOpenAiCompatDriverConnection and validates server RPC URLs", async () => {
    const hub = new ReactiveAwareness();
    const probeFetch = vi.fn(async () => new Response("{}", { status: 200 }));
    class ObservedServerCompat extends ServerOpenAiCompatDriverConnection {}
    ObservedServerCompat.probeFetch = probeFetch as unknown as typeof fetch;
    ObservedServerCompat.awareness = hub;
    ObservedServerCompat.driverName = "server-compat";

    const stop = reaction(
      () => ObservedServerCompat.offers,
      () => {},
    );
    await Promise.resolve();
    stop();
    hub.destroy();
    expect(probeFetch).not.toHaveBeenCalled();

    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "ssrf-rpc-test",
      egressAllowlist: ["llm-gateway.internal"],
    });
    const clients = createKernelTestClients(kernel);
    onTestFinished(async () => {
      clients.dispose();
      await kernel[Symbol.asyncDispose]();
    });
    await kernel.ready;

    await expect(
      clients.control.connections.create({
        source: { kind: "driver", driver: "openai-compat" },
        name: "Local",
        settings: { baseUrl: "http://127.0.0.1:11434/v1" },
        secrets: { apiKey: "sk-x" },
      }),
    ).rejects.toThrow(/blocked host/);

    await expect(
      clients.control.connections.create({
        source: { kind: "mcp" },
        name: "Metadata",
        settings: { url: "http://169.254.169.254/latest" },
      }),
    ).rejects.toThrow(/blocked host/);

    const allowedAdopt = await clients.control.connections.create({
      source: { kind: "driver", driver: "openai-compat" },
      name: "Gateway",
      settings: { baseUrl: "https://llm-gateway.internal/v1" },
      secrets: { apiKey: "sk-gw" },
    });
    expect(allowedAdopt.status).toBe("done");
    if (allowedAdopt.status !== "done") {
      throw new Error(`expected completed connection creation, got ${allowedAdopt.status}`);
    }
    expect(allowedAdopt.result.connectionId).toBeTruthy();

    await expect(
      clients.control.connections.patch({
        connectionId: allowedAdopt.result.connectionId,
        settings: { baseUrl: "http://[::ffff:127.0.0.1]:8080/v1" },
      }),
    ).rejects.toThrow(/blocked host/);

    // Verify AsyncLocalStorage egress policy propagates implicitly into harnessFetch without passing allowlist explicitly.
    const loopbackServer = await listenTestServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("als-egress-ok");
    });
    await expect(
      runWithEgressPolicy({ blockPrivateNetwork: true }, () => harnessFetch(`${loopbackServer.url}/ping`)),
    ).rejects.toThrow(SsrfBlockedError);

    const allowedRes = await runWithEgressPolicy({ blockPrivateNetwork: true, allowlist: ["127.0.0.1"] }, () =>
      harnessFetch(`${loopbackServer.url}/ping`),
    );
    expect({ status: allowedRes.status, body: await allowedRes.text() }).toEqual({
      status: 200,
      body: "als-egress-ok",
    });
  });
});
