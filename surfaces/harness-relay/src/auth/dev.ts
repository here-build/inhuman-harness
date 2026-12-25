// Dev gate for local e2e. Live only while DEV_AUTH_TOKEN is set (in .dev.vars, never in wrangler vars).
// Credential is dev, secret, sub, email joined by dots. The sub has no dots; the email may.

export interface Identity {
  sub: string;
  email: string;
}

const enc = new TextEncoder();
// Generated lazily inside a request handler (global-scope randomness is disallowed in CF Workers).
let hmacKeyPromise: Promise<CryptoKey> | undefined;

async function generateHmacKey(): Promise<CryptoKey> {
  const generated = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  if ("privateKey" in generated) throw new TypeError("expected symmetric HMAC key");
  return generated;
}

function getHmacKey(): Promise<CryptoKey> {
  hmacKeyPromise ??= generateHmacKey().catch((error: unknown) => {
    hmacKeyPromise = undefined;
    throw error;
  });
  return hmacKeyPromise;
}

export function buildDevCredential(secret: string, sub: string, email: string): string {
  return `dev.${secret}.${sub}.${email}`;
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const key = await getHmacKey();
  const [macA, macB] = await Promise.all([
    crypto.subtle.sign("HMAC", key, enc.encode(a)),
    crypto.subtle.sign("HMAC", key, enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(macA, macB);
}

export async function verifyDevSecret(given: string, secret: string | undefined): Promise<boolean> {
  if (!secret || given === "") return false;
  return safeEqual(given, secret);
}

export async function parseDevCredential(
  credential: string,
  secret: string | undefined,
): Promise<Identity | undefined> {
  if (!secret || !credential.startsWith("dev.")) return undefined;
  const [, given, sub, ...email] = credential.split(".");
  const joinedEmail = email.join(".");
  if (!given || !sub || !joinedEmail || !(await safeEqual(given, secret))) return undefined;
  return { sub, email: joinedEmail };
}
