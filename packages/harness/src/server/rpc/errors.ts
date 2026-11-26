import { ORPCError } from "@orpc/server";

export type HarnessRpcErrorCode =
  "BAD_REQUEST" | "UNAUTHORIZED" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT" | "PRECONDITION_FAILED";

export function rpcError(code: HarnessRpcErrorCode, message: string): ORPCError<HarnessRpcErrorCode, undefined> {
  return new ORPCError(code, { message });
}

export function rpcBadRequest(message: string): ORPCError<"BAD_REQUEST", undefined> {
  return new ORPCError("BAD_REQUEST", { message });
}

export function rpcForbidden(message: string): ORPCError<"FORBIDDEN", undefined> {
  return new ORPCError("FORBIDDEN", { message });
}

export function rpcNotFound(message: string): ORPCError<"NOT_FOUND", undefined> {
  return new ORPCError("NOT_FOUND", { message });
}

export function rpcConflict(message: string): ORPCError<"CONFLICT", undefined> {
  return new ORPCError("CONFLICT", { message });
}

export function rpcInvariant(
  condition: unknown,
  message: string,
  code: HarnessRpcErrorCode = "BAD_REQUEST",
): asserts condition {
  if (!condition) {
    throw new ORPCError(code, { message });
  }
}

export function isBadRequestError(error: unknown): boolean {
  return error instanceof ORPCError && error.code === "BAD_REQUEST";
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
