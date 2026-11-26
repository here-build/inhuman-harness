import { describe, expect, it, onTestFinished } from "vitest";

import { createKernelTestClients, isRpcContractError } from "./rpc-test-helper.js";
import { KernelDaemon } from "../daemon/kernel/KernelDaemon.js";
import { MemorySecretsVault } from "../secrets.js";

describe("Server contour OAuth & loopback isolation (#05)", () => {
  it("forbids chatgpt/grok connections.create and mcp-http startAuth on server contour while allowing API-key openrouter", async () => {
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

    await expect(clients.control.connections.create({ source: { kind: "driver", driver: "chatgpt" } })).rejects.toThrow(
      /not allowed on server contour/,
    );
    await expect(clients.control.connections.create({ source: { kind: "driver", driver: "grok" } })).rejects.toThrow(
      /not allowed on server contour/,
    );

    const openrouterAdopted = await clients.driveFlow(
      await clients.control.connections.create({
        source: { kind: "driver", driver: "openrouter" },
        name: "Work OpenRouter",
        secrets: { apiKey: "sk-or-server-1" },
      }),
      () => ({ kind: "dismiss" }),
    );
    expect(openrouterAdopted).toEqual({ status: "done", result: { connectionId: "work-openrouter" } });

    // OpenRouter without preset apiKey on server contour prompts for secret input (never opens loopback OAuth).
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
    expect({
      steps: openrouterPromptSteps,
      result: openrouterInteractive,
      storedKey: kernel.secrets.readConnectionSecrets("prompted-openrouter").apiKey,
    }).toEqual({
      steps: ["input"],
      result: { status: "done", result: { connectionId: "prompted-openrouter" } },
      storedKey: "sk-or-server-pasted",
    });

    // Re-authenticating OpenRouter on server contour also prompts for an API key instead of loopback OAuth.
    const reauthSteps: string[] = [];
    const openrouterReauth = await clients.driveFlow(
      await clients.control.connections.startAuth({ connectionId: "prompted-openrouter" }),
      (step) => {
        reauthSteps.push(step.kind);
        return { kind: "text", input: "sk-or-server-rotated" };
      },
    );
    expect({
      reauthSteps,
      reauthResult: openrouterReauth,
      rotatedKey: kernel.secrets.readConnectionSecrets("prompted-openrouter").apiKey,
      serverDrivers: {
        chatgpt: kernel.doc.root.drivers["chatgpt"] !== undefined,
        grok: kernel.doc.root.drivers["grok"] !== undefined,
        mcpStdio: kernel.doc.root.drivers["mcp-stdio"] !== undefined,
        nous: kernel.doc.root.drivers["nous"] !== undefined,
        openrouter: kernel.doc.root.drivers["openrouter"] !== undefined,
      },
    }).toEqual({
      reauthSteps: ["input"],
      reauthResult: { status: "done", result: { authenticated: true } },
      rotatedKey: "sk-or-server-rotated",
      serverDrivers: {
        chatgpt: false,
        grok: false,
        mcpStdio: false,
        nous: true,
        openrouter: true,
      },
    });

    const mcpAdopted = await clients.driveFlow(
      await clients.control.connections.create({
        source: { kind: "driver", driver: "mcp-http" },
        name: "remote-mcp",
        settings: { url: "https://mcp.example.com/mcp" },
      }),
      () => ({ kind: "dismiss" }),
    );
    expect(mcpAdopted).toEqual({ status: "done", result: { connectionId: "remote-mcp" } });
    if (mcpAdopted.status !== "done") throw new Error("expected done");

    const authErr = await clients.control.connections
      .startAuth({ connectionId: mcpAdopted.result.connectionId })
      .catch((error: unknown) => error);
    expect(isRpcContractError(authErr)).toBe(true);
    expect(authErr).toMatchObject({ code: "FORBIDDEN", status: 403 });
    expect(authErr).toBeInstanceOf(Error);
    expect((authErr as Error).message).toMatch(/only available in local contour/);
  });
});
