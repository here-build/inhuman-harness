export { isRpcContractError, type HarnessErrorCode } from "@inhuman.tools/rpc-core";
export { isDefinedError, ORPCError, type ORPCErrorCode, type ORPCErrorJSON, type ORPCErrorOptions } from "@orpc/client";

/** The WebSocket connection ended (or was closed) before opening or sending. */
export class HarnessClosedError extends Error {
  constructor(message = "connection closed", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "HarnessClosedError";
  }
}
