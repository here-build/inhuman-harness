/**
 * Product composition: shipped driver-provider roster and server/local provider
 * contours. Importing this module loads providers. The public barrel must not.
 */
import { registerProviders } from "@inhuman.tools/harness-provider-sdk";

import { anthropicProvider } from "#harness/providers/anthropic/index.js";
import {
  auxiliaryApiProvider,
  auxiliaryApiServerProvider,
  localMlProvider,
} from "#harness/providers/auxiliary/index.js";
import { chatgptProvider } from "#harness/providers/chatgpt/index.js";
import { grokProvider } from "#harness/providers/grok/index.js";
import { mcpProvider, mcpServerProvider } from "#harness/providers/mcp/index.js";
import { nousProvider } from "#harness/providers/nous/index.js";
import { cacheFlavorFromBaseUrl, type CacheFlavor } from "#harness/providers/openai-compat/index.js";
import { openaiCompatProvider, openaiCompatServerProvider } from "#harness/providers/openai-compat/register.js";
import { openrouterProvider } from "#harness/providers/openrouter/index.js";
import { webProvider } from "#harness/providers/web/registrations/index.js";

import { nousGatewayIntern } from "./provider-roster/nous.js";

export const PRODUCT_PROVIDERS = registerProviders([
  openaiCompatProvider,
  anthropicProvider,
  openrouterProvider,
  nousProvider,
  chatgptProvider,
  grokProvider,
  mcpProvider,
  webProvider,
  nousGatewayIntern,
  localMlProvider,
  auxiliaryApiProvider,
]);

/** Server contour excludes local subprocess drivers, personal loopback OAuth providers, and localhost discovery (#01, #05, #06). */
export const SERVER_PROVIDERS = registerProviders([
  openaiCompatServerProvider,
  anthropicProvider,
  openrouterProvider,
  nousProvider,
  mcpServerProvider,
  webProvider,
  nousGatewayIntern,
  auxiliaryApiServerProvider,
]);

export function providersForContour(contour: "local" | "server") {
  return contour === "server" ? SERVER_PROVIDERS : PRODUCT_PROVIDERS;
}

/**
 * Dedicated vendor for a pasted generic openai-compat URL.
 * Host predicates for grok/chatgpt/openrouter are {@link cacheFlavorFromBaseUrl}.
 */
const DEDICATED_BY_FLAVOR: {
  readonly [K in CacheFlavor]: string | null;
} = {
  grok: "grok",
  chatgpt: "chatgpt",
  openrouter: "openrouter",
  openai: null,
  none: null,
};

const NOUS_INFERENCE_HOST = "inference-api.nousresearch.com";
const ANTHROPIC_API_HOST = "api.anthropic.com";

function hostOf(baseUrl: string): string {
  const rest = baseUrl.trim().replace(/^[a-z][a-z+\-.]*:\/\//i, "");
  return (rest.split(/[/:?#]/, 1)[0] ?? "").toLowerCase();
}

/** Dedicated driver id, or null to keep the generic openai-compat row. */
export function dedicatedCompatDriver(baseUrl: string): string | null {
  const fromFlavor = DEDICATED_BY_FLAVOR[cacheFlavorFromBaseUrl(baseUrl)];
  if (fromFlavor != null) return fromFlavor;
  const host = hostOf(baseUrl);
  if (host === ANTHROPIC_API_HOST || host.endsWith(`.${ANTHROPIC_API_HOST}`)) {
    return "anthropic";
  }
  if (host === NOUS_INFERENCE_HOST || host.endsWith(`.${NOUS_INFERENCE_HOST}`)) {
    return "nous";
  }
  return null;
}
