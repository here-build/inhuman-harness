/**
 * Nous Portal: openai-compat over device-code OAuth.
 * @see https://portal.nousresearch.com/api-docs
 */
import {
  OidcConnectionBase,
  secretsFromTokens,
  type OidcAdoptArgs,
  type OidcAdoptBags,
  type OidcAdoptCallback,
} from "#harness/providers/auth/index.js";

import {
  NOUS_BASE_URL,
  NOUS_LOGIN_HINT,
  NOUS_OIDC_PROFILE,
  pollNousDeviceToken,
  requestNousDeviceCode,
} from "./auth.js";

function asAdoptString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export class NousDriverConnection extends OidcConnectionBase {
  static override oidcProfile = NOUS_OIDC_PROFILE;
  static override configurationLabel = "nous";
  static offers = [
    {
      name: "Nous Portal",
      description: "Nous Research inference API",
      live: true,
      adoptable: true,
      settings: { baseUrl: NOUS_BASE_URL },
    },
  ];

  protected override catalogTitle(): string {
    return "Nous Portal";
  }

  static override async adopt(args: OidcAdoptArgs, callback: OidcAdoptCallback): Promise<OidcAdoptBags> {
    const settings = { ...(args.settings ?? {}), baseUrl: NOUS_BASE_URL };
    const name = asAdoptString(args.name) || "Nous Portal";
    const device = await requestNousDeviceCode();
    await callback({
      kind: "open-url",
      url: device.verificationUriComplete,
      description: device.userCode !== "" ? `${NOUS_LOGIN_HINT} (code: ${device.userCode})` : NOUS_LOGIN_HINT,
      ...(device.userCode !== "" ? { code: device.userCode } : {}),
    });
    return {
      name,
      settings,
      secrets: secretsFromTokens(await pollNousDeviceToken(device, args.signal)),
    };
  }
}
