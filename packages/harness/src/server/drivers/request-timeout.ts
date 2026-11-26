/**
 * Per-provider undici timeout configuration and non-mutating `harnessFetch` (#10).
 * Re-exported here so existing driver imports keep working without side effects
 * on `globalThis.fetch` or `setGlobalDispatcher`.
 */
export {
  BODY_TIMEOUT_MS,
  createHarnessHttpAgent,
  defaultHarnessHttpAgent,
  harnessFetch,
  HEADERS_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  type HarnessHttpAgentOptions,
} from "../../providers/http-agent.js";
