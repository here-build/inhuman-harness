import {
  type AnyContractRouter,
  type ContractProcedure,
  type HTTPMethod,
  type HTTPPath,
  isContractProcedure,
  oc,
  ORPCError,
} from "@orpc/contract";
import type { z } from "zod";

/** Logical authorization & deployment plane owning a procedure. */
export type RpcPlane = "runtime" | "control" | "local" | "flow";

/** Domain resource target addressed by a procedure. */
export type RpcTarget = "kernel" | "project" | "session" | "flow";

/** Minimum principal role authorized to invoke a procedure. */
export type RpcAudience = "client" | "operator";

/** Deployment contour on which a procedure may be mounted. */
export type RpcContour = "local" | "server";

/**
 * Closed set of canonical harness RPC error codes mapped to HTTP status codes
 * via oRPC's native error map.
 */
export const harnessErrors = {
  UNAUTHORIZED: { status: 401 },
  FORBIDDEN: { status: 403 },
  NOT_FOUND: { status: 404 },
  BAD_REQUEST: { status: 400 },
  INPUT_VALIDATION_FAILED: { status: 422 },
  CONFLICT: { status: 409 },
  PRECONDITION_FAILED: { status: 412 },
  INTERNAL_SERVER_ERROR: { status: 500 },
} as const;

export type HarnessErrorCode = keyof typeof harnessErrors;

/** Optional delegated capability that may allow `client` role onto a specific operator procedure. */
export type RpcClientCapability = "connections";

/** Metadata carried on every harness RPC procedure. */
export interface HarnessMeta {
  readonly plane: RpcPlane;
  readonly target: RpcTarget;
  readonly audience: RpcAudience;
  readonly contours: readonly RpcContour[];
  readonly allowRemote: boolean;
  readonly idempotent?: boolean;
  readonly mayFlow?: true;
  readonly clientCapability?: RpcClientCapability;
}

export type HarnessProcedure<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> = ContractProcedure<
  I,
  O,
  typeof harnessErrors,
  HarnessMeta
>;

export interface ProcedureRouteDoc {
  readonly target: RpcTarget;
  readonly method: Exclude<HTTPMethod, "HEAD">;
  readonly path: HTTPPath;
  readonly summary: string;
  readonly description?: string;
  readonly tag?: string;
  readonly idempotent?: boolean;
  readonly mayFlow?: true;
  readonly clientCapability?: RpcClientCapability;
}

export const baseContract = oc.errors(harnessErrors);

/** Define an RPC procedure belonging to a plane with explicit policy metadata and HTTP route. */
export function definePlaneProcedure(
  policy: {
    readonly plane: RpcPlane;
    readonly audience: RpcAudience;
    readonly contours: readonly RpcContour[];
    readonly allowRemote: boolean;
  },
  doc: ProcedureRouteDoc,
) {
  const meta: HarnessMeta = {
    plane: policy.plane,
    target: doc.target,
    audience: policy.audience,
    contours: policy.contours,
    allowRemote: policy.allowRemote,
    ...(doc.idempotent === true ? { idempotent: true } : {}),
    ...(doc.mayFlow === true ? { mayFlow: true } : {}),
    ...(doc.clientCapability === undefined ? {} : { clientCapability: doc.clientCapability }),
  };
  return baseContract.$meta<HarnessMeta>(meta).route({
    method: doc.method,
    path: doc.path,
    summary: doc.summary,
    ...(doc.description === undefined ? {} : { description: doc.description }),
    tags: [doc.tag ?? policy.plane],
  });
}

/** Define a `runtime` plane procedure (client + operator, local + server, remote allowed). */
export function runtimeProc(doc: ProcedureRouteDoc) {
  return definePlaneProcedure(
    {
      plane: "runtime",
      audience: "client",
      contours: ["local", "server"],
      allowRemote: true,
    },
    doc,
  );
}

/** Define a `control` plane procedure (operator only, local + server, remote allowed). */
export function controlProc(doc: ProcedureRouteDoc) {
  return definePlaneProcedure(
    {
      plane: "control",
      audience: "operator",
      contours: ["local", "server"],
      allowRemote: true,
    },
    doc,
  );
}

/** Define a `local` plane procedure (operator only, local contour only, never remote). */
export function localProc(doc: ProcedureRouteDoc) {
  return definePlaneProcedure(
    {
      plane: "local",
      audience: "operator",
      contours: ["local"],
      allowRemote: false,
    },
    doc,
  );
}

/** Define a `flow` continuation procedure (inherits plane/owner/remote checks at FlowStore). */
export function flowProc(doc: ProcedureRouteDoc) {
  return definePlaneProcedure(
    {
      plane: "flow",
      audience: "client",
      contours: ["local", "server"],
      allowRemote: true,
    },
    doc,
  );
}

export interface ContractEntry {
  readonly path: readonly string[];
  readonly procedure: HarnessProcedure;
  readonly meta: HarnessMeta;
}

/** Traverse any contract router tree in declaration order. */
export function listProcedures(router: AnyContractRouter, path: readonly string[] = []): ContractEntry[] {
  if (isContractProcedure(router)) {
    return [{ path, procedure: router as HarnessProcedure, meta: router["~orpc"].meta as HarnessMeta }];
  }
  return Object.entries(router).flatMap(([key, child]) => listProcedures(child, [...path, key]));
}

const CONTRACT_ERROR_CODES: ReadonlySet<string> = new Set([
  "UNAUTHORIZED",
  "FORBIDDEN",
  "NOT_FOUND",
  "BAD_REQUEST",
  "INPUT_VALIDATION_FAILED",
  "CONFLICT",
  "PRECONDITION_FAILED",
]);

/** Contract-level HTTP/oRPC rejections (distinct from network or transport failures). */
export function isRpcContractError(error: unknown): boolean {
  return error instanceof ORPCError && CONTRACT_ERROR_CODES.has(error.code);
}
