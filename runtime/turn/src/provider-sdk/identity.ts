import { PROVIDER_SDK_CONTRACT } from "./schemas/provider.js";

/** Process-local brands. Not plugin-sdk InhumanPlugin and not an Expectation kind. */
export const providerBrand = {
  descriptor: Symbol.for("./index.js:descriptor"),
  registration: Symbol.for("./index.js:registration"),
  driver: Symbol.for("./index.js:driver"),
} as const;

export type ProviderSdkContract = typeof PROVIDER_SDK_CONTRACT;

export function isCompatibleContract(contract: unknown): contract is ProviderSdkContract {
  return contract === PROVIDER_SDK_CONTRACT;
}
