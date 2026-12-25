const GENERATIVE_LANGUAGE_HOST = "generativelanguage.googleapis.com";
const VERTEX_PROBE_URL = "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-flash:generateContent";
const VERTEX_PROBE_TIMEOUT_MS = 3_000;

export const GOOGLE_CLOUD_VERTEX_KEY_ERROR =
  "You are using a Google Cloud (Vertex AI) key, which is not supported by Google AI Studio. Use a Google AI Studio API key or a Google Cloud / Vertex AI provider.";

export const GOOGLE_CLOUD_DISABLED_API_ERROR =
  "This Google Cloud API key does not have the Generative Language API enabled. Enable it in Google Cloud Console or use a Google AI Studio API key.";

function hostnameOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isGcpDisabledBody(body: string): boolean {
  return (
    body.includes("API_KEY_SERVICE_BLOCKED") ||
    body.includes("SERVICE_DISABLED") ||
    body.includes("Generative Language API has not been used")
  );
}

/**
 * When `generativelanguage.googleapis.com` rejects a key, checks whether the
 * credential is a Google Cloud / Vertex AI key so the UI can explain the
 * provider mismatch instead of showing a generic sign-in error.
 */
export async function detectGoogleCloudKeyMismatch(options: {
  readonly baseUrl: string;
  readonly status: number;
  readonly body: string;
  readonly apiKey: string | undefined;
  readonly fetchImpl: (url: string, init: RequestInit) => Promise<Response>;
}): Promise<string | undefined> {
  if (hostnameOf(options.baseUrl) !== GENERATIVE_LANGUAGE_HOST) return undefined;
  if (options.status !== 400 && options.status !== 401 && options.status !== 403) return undefined;

  if (isGcpDisabledBody(options.body)) {
    return GOOGLE_CLOUD_DISABLED_API_ERROR;
  }

  const key = options.apiKey?.trim() ?? "";
  if (key === "") return undefined;

  if (key.startsWith("AQ.") || key.startsWith("ya29.")) {
    return GOOGLE_CLOUD_VERTEX_KEY_ERROR;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), VERTEX_PROBE_TIMEOUT_MS);
  try {
    const res = await options.fetchImpl(VERTEX_PROBE_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": key,
      },
      body: "{}",
      signal: ctrl.signal,
    });
    // Empty `{}` triggers 400 INVALID_ARGUMENT (or 200) only after auth succeeds.
    if (res.status === 400 || res.ok) {
      return GOOGLE_CLOUD_VERTEX_KEY_ERROR;
    }
  } catch {
    // Ignore probe errors; fall back to the original models probe failure.
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}
