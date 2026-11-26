import { invariant } from "@inhuman.tools/error-with-invariant";
import type { FlowPromptFn } from "@inhuman.tools/rpc-core/server";

import {
  authorizeInBrowser,
  generateCodeVerifier,
  pkceChallenge,
  wrapFetchFailure,
} from "#harness/providers/auth/index.js";
import { harnessFetch } from "#harness/providers/http-agent.js";
import {
  getOpenRouterAccount,
  OpenAiCompatDriverConnection,
  type AccountSnapshot,
  type CacheFlavor,
} from "#harness/providers/openai-compat/index.js";

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const AUTH_ORIGIN = "https://openrouter.ai";
const KEYS_URL = "https://openrouter.ai/api/v1/auth/keys";
const KEY_LABEL = "Harness";
const LOGIN_HINT = "Authorize OpenRouter in the browser";

export class OpenRouterDriverConnection extends OpenAiCompatDriverConnection {
  static override configurationLabel = "openrouter";
  static offers = [
    {
      name: "OpenRouter",
      description: "OpenRouter API",
      live: true,
      adoptable: true,
      settings: { baseUrl: OPENROUTER_BASE_URL },
    },
  ];
  static override async adopt(
    args: {
      name?: string;
      settings?: Record<string, unknown>;
      reauthenticate?: boolean;
      signal?: AbortSignal;
      secrets?: Readonly<Record<string, string>>;
      allowLoopback?: boolean;
      oauthHolders?: Map<string, () => void>;
    },
    callback: FlowPromptFn,
  ): Promise<{
    readonly name?: string;
    readonly settings: Record<string, unknown>;
    readonly secrets: Record<string, string>;
  }> {
    const settings = { ...(args.settings ?? {}), baseUrl: OPENROUTER_BASE_URL };
    const name = asAdoptString(args.name) || "OpenRouter";
    if (args.allowLoopback === false) {
      const preset = args.reauthenticate === true ? "" : asAdoptString(args.secrets?.apiKey);
      if (preset !== "") {
        return { name, settings, secrets: { apiKey: preset } };
      }
      const answer = await callback({
        kind: "input",
        title: "OpenRouter API key",
        description: "Paste an OpenRouter API key",
        secret: true,
      });
      const apiKey = answer.kind === "text" ? answer.input.trim() : "";
      if (apiKey === "") throw new Error("OpenRouter needs an API key");
      return { name, settings, secrets: { apiKey } };
    }
    const minted = await mintOpenRouterPkce();
    const authorized = await authorizeInBrowser(callback, {
      authUrl: minted.url,
      description: LOGIN_HINT,
      paste: "Or paste an OpenRouter key",
      signal: args.signal,
      allowLoopback: args.allowLoopback,
      holders: args.oauthHolders,
    });
    const code = "pasted" in authorized ? authorized.pasted : authorized.code;
    if (code.startsWith("sk-")) return { name, settings, secrets: { apiKey: code } };
    return {
      name,
      settings,
      secrets: {
        apiKey: await exchangeOpenRouterCode(code, minted.verifier),
      },
    };
  }

  override cacheFlavor(): CacheFlavor {
    return "openrouter";
  }

  protected override accountPolls(): boolean {
    return this.secretField("apiKey") !== undefined;
  }

  protected override async loadAccount(): Promise<AccountSnapshot | undefined> {
    const apiKey = this.secretField("apiKey");
    if (typeof apiKey !== "string") return undefined;
    return getOpenRouterAccount({
      baseUrl: this.settings.baseUrl,
      apiKey,
      fetch: (input, init) => this.accountDoor(input, init),
    });
  }
}

async function mintOpenRouterPkce(): Promise<{ verifier: string; url: string }> {
  const verifier = generateCodeVerifier();
  const url = new URL("/auth", AUTH_ORIGIN);
  url.searchParams.set("code_challenge", await pkceChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("key_label", KEY_LABEL);
  return { verifier, url: url.toString() };
}

async function exchangeOpenRouterCode(code: string, verifier: string): Promise<string> {
  let response: Response;
  try {
    response = await harnessFetch(KEYS_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code,
        code_verifier: verifier,
        code_challenge_method: "S256",
      }),
    });
  } catch (error) {
    throw wrapFetchFailure(error, { why: "openrouter key exchange", method: "POST", url: KEYS_URL });
  }
  invariant(response.ok, `OpenRouter key exchange failed (${response.status})`);
  const body: unknown = await response.json();
  const key =
    typeof body === "object" && body !== null && "key" in body && typeof body.key === "string" ? body.key.trim() : "";
  invariant(key !== "", "OpenRouter key exchange returned no key");
  return key;
}

function asAdoptString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}
