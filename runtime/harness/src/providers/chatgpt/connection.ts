/**
 * ChatGPT subscription: Responses (`POST /responses`, SSE
 * `response.output_text.delta`), not chat/completions. Catalog rows use
 * `{ models: [{ slug }] }`.
 */
import {
  OidcConnectionBase,
  type OidcAdoptArgs,
  type OidcAdoptBags,
  type OidcAdoptCallback,
  type OidcProfile,
} from "#harness/providers/auth/index.js";
import {
  chatgptCacheAffinity,
  getChatGptAccount,
  type AccountSnapshot,
  type CacheAffinity,
  type CacheFlavor,
} from "#harness/providers/openai-compat/index.js";

/** Unlocks the Codex catalog; older versions return `{ models: [] }`. */
export const CHATGPT_CLIENT_VERSION = "1.0.0";

export class ChatGptDriverConnection extends OidcConnectionBase {
  static override oidcProfile: OidcProfile = {
    driver: "chatgpt",
    clientId: "app_EMoamEEZ73f0CkXaXp7hrann",
    authorizeUrl: "https://auth.openai.com/oauth/authorize",
    tokenUrl: "https://auth.openai.com/oauth/token",
    userinfoUrl: "https://auth.openai.com/api/accounts/oauth/userinfo",
    scope: "openid profile email offline_access",
    extraAuthorize: {
      originator: "codex_cli_rs",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
    },
    loginHint: "Authorize ChatGPT in the browser",
    baseUrl: "https://chatgpt.com/backend-api/codex",
  };
  static override configurationLabel = "chatgpt";
  static offers = [
    {
      name: "ChatGPT",
      description: "ChatGPT subscription",
      live: true,
      adoptable: true,
      settings: { baseUrl: "https://chatgpt.com/backend-api/codex" },
    },
  ];

  static override async adopt(
    this: typeof ChatGptDriverConnection,
    args: OidcAdoptArgs,
    callback: OidcAdoptCallback,
  ): Promise<OidcAdoptBags> {
    return this.adoptOidc(this.oidcProfile, args, callback);
  }

  protected override catalogTitle(): string {
    return "ChatGPT";
  }

  protected override modelsRequestUrl(): string {
    return `${this.settings.baseUrl}/models?client_version=${CHATGPT_CLIENT_VERSION}`;
  }

  override completionRequestUrl(): string {
    return `${this.settings.baseUrl}/responses`;
  }

  override completionApi() {
    return "responses" as const;
  }

  protected override authHeaders(): Record<string, string> {
    const accountId = this.secrets.get("accountId");
    return {
      originator: "codex_cli_rs",
      "user-agent": `codex_cli_rs/${CHATGPT_CLIENT_VERSION}`,
      ...(typeof accountId === "string" && accountId.length > 0 ? { "chatgpt-account-id": accountId } : {}),
    };
  }

  override cacheFlavor(): CacheFlavor {
    return "chatgpt";
  }

  /** `session-id` / `thread-id` headers plus body `prompt_cache_key`. */
  override cacheAffinity(sessionId: string, _model: string): CacheAffinity {
    return chatgptCacheAffinity(sessionId);
  }

  protected override accountPolls(): boolean {
    return true;
  }

  /**
   * 5h + weekly remaining. Codex `/status` reads the same path.
   * GET `https://chatgpt.com/backend-api/wham/usage`
   */
  protected override async loadAccount(): Promise<AccountSnapshot | undefined> {
    const token = this.secrets.get("apiKey");
    if (typeof token !== "string" || token.length === 0) return undefined;
    const plan = this.secrets.get("plan");
    const snap = await getChatGptAccount({
      baseUrl: this.settings.baseUrl,
      apiKey: token,
      headers: this.authHeaders(),
      fetch: (input, init) => this.accountDoor(input, init),
    });
    if (typeof plan === "string" && plan !== "" && snap.identityDetail.plan === undefined) {
      return {
        ...snap,
        identityDetail: { ...snap.identityDetail, plan },
      };
    }
    return snap;
  }
}
