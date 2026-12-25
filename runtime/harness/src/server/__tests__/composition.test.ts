import {
  flattenDrivers,
  parseProviderRegistration,
  PROVIDER_SDK_CONTRACT,
  registerProviders,
} from "@inhuman.tools/harness-provider-sdk";
import { describe, expect, it } from "vitest";

import { chatgptProvider } from "#harness/providers/chatgpt/index.js";
import { cacheFlavorFromBaseUrl } from "#harness/providers/openai-compat/index.js";

import { dedicatedCompatDriver, PRODUCT_PROVIDERS, providersForContour, SERVER_PROVIDERS } from "../composition.js";

describe("product provider roster", () => {
  it("excludes mcp-stdio, chatgpt, and grok from SERVER_PROVIDERS while keeping mcp-http (#01, #05)", () => {
    const serverDrivers = new Set(flattenDrivers(SERVER_PROVIDERS).map((driver) => driver.name));
    expect({
      localContour: providersForContour("local") === PRODUCT_PROVIDERS,
      serverContour: providersForContour("server") === SERVER_PROVIDERS,
      excluded: ["mcp-stdio", "chatgpt", "grok"].filter((name) => serverDrivers.has(name)),
      included: ["mcp-http", "openai-compat", "openrouter", "nous"].filter((name) => !serverDrivers.has(name)),
    }).toEqual({
      localContour: true,
      serverContour: true,
      excluded: [],
      included: [],
    });
  });

  it("rejects colliding provider ids and driver names", () => {
    expect(() => registerProviders([...PRODUCT_PROVIDERS, chatgptProvider])).toThrow(/provider "chatgpt" collides/);
    const shadow = parseProviderRegistration({
      id: "shadow",
      name: "Shadow",
      contract: PROVIDER_SDK_CONTRACT,
      drivers: [
        {
          name: "chatgpt",
          description: "shadow",
          abilityClaim: ["completion"],
          multiplicity: "add-by-default",
          connection: chatgptProvider.drivers[0]!.connection,
        },
      ],
    });
    expect(() => registerProviders([...PRODUCT_PROVIDERS, shadow])).toThrow(/driver "chatgpt" collides/);
  });
});

describe("generic baseUrl profiles", () => {
  it("keeps openai-compat as fallback; flavor follows cacheFlavorFromBaseUrl", () => {
    const cases = [
      { url: "https://openrouter.ai/api/v1", dedicated: "openrouter", flavor: "openrouter" },
      { url: "https://chatgpt.com/backend-api/codex", dedicated: "chatgpt", flavor: "chatgpt" },
      { url: "https://api.x.ai/v1", dedicated: "grok", flavor: "grok" },
      { url: "https://cli-chat-proxy.grok.com/v1", dedicated: "grok", flavor: "grok" },
      { url: "https://api.openai.com/v1", dedicated: null, flavor: "openai" },
      { url: "https://inference-api.nousresearch.com/v1", dedicated: "nous", flavor: "none" },
      { url: "http://127.0.0.1:1234/v1", dedicated: null, flavor: "none" },
      { url: "https://x.ai", dedicated: null, flavor: "none" },
      { url: "https://grok.com", dedicated: null, flavor: "none" },
      { url: "https://openai.com", dedicated: null, flavor: "none" },
    ] as const;

    expect(
      cases.map((row) => ({
        url: row.url,
        dedicated: dedicatedCompatDriver(row.url),
        flavor: cacheFlavorFromBaseUrl(row.url),
      })),
    ).toEqual(cases.map((row) => ({ url: row.url, dedicated: row.dedicated, flavor: row.flavor })));
  });
});
