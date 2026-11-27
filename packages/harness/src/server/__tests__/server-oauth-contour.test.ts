import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { runWithEgressPolicy } from "#harness/providers/ssrf.js";

import { createKernelTestClients, isRpcContractError } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { MemorySecretsVault } from "../secrets.js";
import { attachScriptedModel, scriptedConnectionId } from "../testkit/scripted-model.js";

describe("Server contour OAuth, loopback, and private-connection isolation (#05)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("forbids chatgpt/grok, runs openrouter API-key & nous device-code without loopback, skips loopback on 401 mcp-http, and guards __prv_*", async () => {
    const kernel = new KernelDaemon({
      contour: "server",
      kernelId: "server-oauth-test",
      secrets: new MemorySecretsVault(),
      ownsSecrets: true,
    });
    const clients = createKernelTestClients(kernel, { contour: "server" });
    onTestFinished(async () => {
      clients.dispose();
      await kernel[Symbol.asyncDispose]();
    });
    await kernel.ready;

    // 1. Blocked local-only completion drivers and API-key / interactive OpenRouter flows on server contour.
    const blockedDrivers = await Promise.all(
      (["chatgpt", "grok"] as const).map((driver) =>
        clients.control.connections.create({ source: { kind: "driver", driver } }).then(
          () => "ALLOWED",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        ),
      ),
    );

    const openrouterAdopted = await clients.driveFlow(
      await clients.control.connections.create({
        source: { kind: "driver", driver: "openrouter" },
        name: "Work OpenRouter",
        secrets: { apiKey: "sk-or-server-1" },
      }),
      () => ({ kind: "dismiss" }),
    );

    const openrouterPromptSteps: string[] = [];
    const openrouterInteractive = await clients.driveFlow(
      await clients.control.connections.create({
        source: { kind: "driver", driver: "openrouter" },
        name: "Prompted OpenRouter",
      }),
      (step) => {
        openrouterPromptSteps.push(step.kind);
        return { kind: "text", input: "sk-or-server-pasted" };
      },
    );
    const keyAfterCreate = kernel.secrets.readConnectionSecrets("prompted-openrouter").apiKey;

    const reauthSteps: string[] = [];
    const openrouterReauth = await clients.driveFlow(
      await clients.control.connections.startAuth({ connectionId: "prompted-openrouter" }),
      (step) => {
        reauthSteps.push(step.kind);
        return { kind: "text", input: "sk-or-server-rotated" };
      },
    );

    // 2. Nous Portal runs RFC 8628 device-code flow (`open-url`, zero loopback listener) for create & startAuth.
    let nousTokenIssue = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://portal.nousresearch.com/api/oauth/device/code") {
        return Promise.resolve(
          Response.json({
            device_code: "nous-dev-1",
            user_code: "NOUS-1234",
            verification_uri: "https://portal.nousresearch.com/manage-subscription",
            verification_uri_complete: "https://portal.nousresearch.com/manage-subscription?user_code=NOUS-1234",
            expires_in: 300,
            interval: 0,
          }),
        );
      }
      if (url === "https://portal.nousresearch.com/api/oauth/token") {
        nousTokenIssue += 1;
        return Promise.resolve(
          Response.json({
            access_token: `nous-at-${nousTokenIssue}`,
            refresh_token: `nous-rt-${nousTokenIssue}`,
            expires_in: 3600,
          }),
        );
      }
      return realFetch(input, init);
    });

    const nousCreateSteps: string[] = [];
    const nousCreated = await clients.driveFlow(
      await clients.control.connections.create({ source: { kind: "driver", driver: "nous" }, name: "Server Nous" }),
      (step) => {
        nousCreateSteps.push(step.kind);
        return { kind: "opened", url: step.kind === "open-url" ? step.url : "" };
      },
    );
    const nousSecretsAfterCreate = kernel.secrets.readConnectionSecrets("server-nous");

    const nousReauthSteps: string[] = [];
    const nousReauth = await clients.driveFlow(
      await clients.control.connections.startAuth({ connectionId: "server-nous" }),
      (step) => {
        nousReauthSteps.push(step.kind);
        return { kind: "opened", url: step.kind === "open-url" ? step.url : "" };
      },
    );
    const nousSecretsAfterReauth = kernel.secrets.readConnectionSecrets("server-nous");
    vi.unstubAllGlobals();

    // 3. Real local 401 MCP server advertising OAuth Protected Resource Metadata:
    //    - Blocked by default server SSRF policy without allowlist.
    //    - With 127.0.0.1 allowlisted, server contour adopts via optional token prompt without
    //      probing /.well-known/oauth-protected-resource or opening a loopback callback server.
    //    - connections.startAuth on that mcp-http connection rejects 403 FORBIDDEN.
    const oauthServerRequests: string[] = [];
    const oauthMcpServer = createServer((req, res) => {
      oauthServerRequests.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
      const addr = oauthMcpServer.address() as AddressInfo;
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": `Bearer resource_metadata="http://127.0.0.1:${addr.port}/.well-known/oauth-protected-resource"`,
      });
      res.end(JSON.stringify({ error: "unauthorized" }));
    });
    await new Promise<void>((resolve) => oauthMcpServer.listen(0, "127.0.0.1", () => resolve()));
    onTestFinished(
      () =>
        new Promise<void>((resolve) => {
          oauthMcpServer.close(() => resolve());
          oauthMcpServer.closeAllConnections?.();
        }),
    );
    const mcpPort = (oauthMcpServer.address() as AddressInfo).port;
    const mcp401Url = `http://127.0.0.1:${mcpPort}/mcp`;

    const ssrfBlocked = await runWithEgressPolicy({ blockPrivateNetwork: true }, () =>
      clients.control.connections
        .create({ source: { kind: "mcp", input: mcp401Url }, name: "blocked-loopback-mcp" })
        .then(
          () => "ALLOWED",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        ),
    );

    const mcpPromptSteps: Array<{ kind: string; description?: string; secret?: boolean }> = [];
    const mcpAdopted = await runWithEgressPolicy(
      { blockPrivateNetwork: true, allowlist: ["127.0.0.1"] },
      async () =>
        await clients.driveFlow(
          await clients.control.connections.create({
            source: { kind: "mcp", input: mcp401Url },
            name: "remote-401-mcp",
          }),
          (step) => {
            mcpPromptSteps.push({
              kind: step.kind,
              ...(step.kind === "input" ? { description: step.description, secret: step.secret } : {}),
            });
            return { kind: "text", input: "" };
          },
        ),
    );
    if (mcpAdopted.status !== "done") throw new Error("expected mcp adopt to complete");
    const mcpConnId = (mcpAdopted.result as { connectionId: string }).connectionId;

    const startAuthErr = await clients.control.connections
      .startAuth({ connectionId: mcpConnId })
      .catch((error: unknown) => error);

    // 4. Private plugin connections (`__prv_*`) cannot be patched, deleted, authenticated, logged out, or probed via RPC.
    const proj = kernel.project("/virtual/private-conn-guard");
    await proj.ready;
    const sess = await proj.session("s-prv");
    attachScriptedModel(kernel, sess);
    const prvId = scriptedConnectionId();
    kernel.secrets.writeConnectionSecrets(prvId, { token: "ephemeral-prv-token" });

    const prvOps = {
      patch: await clients.control.connections
        .patch({ connectionId: prvId, name: "hijacked" })
        .catch((error: unknown) => error),
      delete: await clients.control.connections.delete({ connectionId: prvId }).catch((error: unknown) => error),
      startAuth: await clients.control.connections.startAuth({ connectionId: prvId }).catch((error: unknown) => error),
      logout: await clients.control.connections.logout({ connectionId: prvId }).catch((error: unknown) => error),
      refreshModels: await clients.control.connections
        .refreshModels({ connectionId: prvId })
        .catch((error: unknown) => error),
    };
    const prvCodes = Object.fromEntries(
      Object.entries(prvOps).map(([op, error]) => [
        op,
        isRpcContractError(error) ? `${error.code}:${error.status}` : String(error),
      ]),
    );

    expect({
      blockedDrivers: blockedDrivers.map((msg) => /not allowed on server contour/.test(msg)),
      openrouterAdopted,
      openrouterInteractive: { steps: openrouterPromptSteps, result: openrouterInteractive, keyAfterCreate },
      openrouterReauth: {
        steps: reauthSteps,
        result: openrouterReauth,
        rotatedKey: kernel.secrets.readConnectionSecrets("prompted-openrouter").apiKey,
      },
      nousDeviceOAuth: {
        createSteps: nousCreateSteps,
        created: nousCreated,
        secretsAfterCreate: {
          apiKey: nousSecretsAfterCreate.apiKey,
          refreshToken: nousSecretsAfterCreate.refreshToken,
        },
        reauthSteps: nousReauthSteps,
        reauth: nousReauth,
        secretsAfterReauth: {
          apiKey: nousSecretsAfterReauth.apiKey,
          refreshToken: nousSecretsAfterReauth.refreshToken,
        },
      },
      serverDrivers: {
        chatgpt: kernel.doc.root.drivers["chatgpt"] !== undefined,
        grok: kernel.doc.root.drivers["grok"] !== undefined,
        mcpStdio: kernel.doc.root.drivers["mcp-stdio"] !== undefined,
        nous: kernel.doc.root.drivers["nous"] !== undefined,
        openrouter: kernel.doc.root.drivers["openrouter"] !== undefined,
      },
      mcp401: {
        ssrfBlocked: /private|loopback|not allowed|blocked/i.test(ssrfBlocked),
        oauthProbeCount: oauthServerRequests.length,
        promptSteps: mcpPromptSteps,
        adopted: mcpAdopted,
        startAuthErr: isRpcContractError(startAuthErr)
          ? {
              code: startAuthErr.code,
              status: startAuthErr.status,
              localOnly: /only available in local contour/.test(startAuthErr.message),
            }
          : null,
      },
      privateGuard: {
        codes: prvCodes,
        stillRegistered: kernel.connections[prvId] !== undefined,
        secretIntact: kernel.secrets.readConnectionSecrets(prvId).token,
      },
    }).toEqual({
      blockedDrivers: [true, true],
      openrouterAdopted: { status: "done", result: { connectionId: "work-openrouter" } },
      openrouterInteractive: {
        steps: ["input"],
        result: { status: "done", result: { connectionId: "prompted-openrouter" } },
        keyAfterCreate: "sk-or-server-pasted",
      },
      openrouterReauth: {
        steps: ["input"],
        result: { status: "done", result: { authenticated: true } },
        rotatedKey: "sk-or-server-rotated",
      },
      nousDeviceOAuth: {
        createSteps: ["open-url"],
        created: { status: "done", result: { connectionId: "server-nous" } },
        secretsAfterCreate: { apiKey: "nous-at-1", refreshToken: "nous-rt-1" },
        reauthSteps: ["open-url"],
        reauth: { status: "done", result: { authenticated: true } },
        secretsAfterReauth: { apiKey: "nous-at-2", refreshToken: "nous-rt-2" },
      },
      serverDrivers: { chatgpt: false, grok: false, mcpStdio: false, nous: true, openrouter: true },
      mcp401: {
        ssrfBlocked: true,
        oauthProbeCount: 0,
        promptSteps: [
          {
            kind: "input",
            description: "Optional. Empty to skip. OAuth browser callback is local-only.",
            secret: true,
          },
        ],
        adopted: { status: "done", result: { connectionId: "remote-401-mcp" } },
        startAuthErr: { code: "FORBIDDEN", status: 403, localOnly: true },
      },
      privateGuard: {
        codes: {
          patch: "FORBIDDEN:403",
          delete: "FORBIDDEN:403",
          startAuth: "FORBIDDEN:403",
          logout: "FORBIDDEN:403",
          refreshModels: "FORBIDDEN:403",
        },
        stillRegistered: true,
        secretIntact: "ephemeral-prv-token",
      },
    });
  });
});
