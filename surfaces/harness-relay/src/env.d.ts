// Runtime secrets & optional test bindings not listed in wrangler.jsonc vars.
interface Env {
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  DEV_AUTH_TOKEN?: string;
  /** Explicitly opt-in to email/password auth in tests or local dev ("1"). Disabled by default in production. */
  ALLOW_PASSWORD_AUTH?: string;
  /** Milliseconds the daemon room socket outlives the last browser (default 30000). Tests shorten it. */
  ROOM_GRACE_MS?: string;
  /** Milliseconds daemon room sockets outlive a lost control socket (default 60000). */
  CONTROL_GRACE_MS?: string;
}
