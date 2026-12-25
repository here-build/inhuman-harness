/**
 * Native Anthropic Messages API driver registration.
 */
import { parseProviderRegistration, PROVIDER_SDK_CONTRACT } from "@inhuman.tools/harness-provider-sdk";

import { AnthropicDriverConnection } from "./connection.js";

export const ANTHROPIC_DRIVER_NAME = "anthropic";

export const anthropicProvider = parseProviderRegistration({
  id: ANTHROPIC_DRIVER_NAME,
  name: "Anthropic",
  description: "Native Anthropic Messages API (Claude)",
  contract: PROVIDER_SDK_CONTRACT,
  drivers: [
    {
      name: ANTHROPIC_DRIVER_NAME,
      description: "Native Anthropic Messages API",
      abilityClaim: ["completion"],
      multiplicity: "add-by-default",
      connection: AnthropicDriverConnection,
    },
  ],
});
