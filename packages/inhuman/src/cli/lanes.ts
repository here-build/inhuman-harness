import { randomUUID } from "node:crypto";

import type {
  ConnectionRow,
  KernelStateRow,
  PendingApprovalRow,
  ProjectRow,
  ScmResourceRow,
  ScopeNodeRow,
  SessionNodeRow,
  SessionRow,
  ShapeDeltaFrame,
  StoredGrantRow,
  UiSlotRow,
  UpdateLaneName,
  UpdateLaneParamsMap,
} from "@inhuman.tools/harness-contract";
import type { KernelHandle } from "@inhuman.tools/harness-sdk";

export type CliLaneRowMap = {
  kernel_meta: KernelStateRow;
  projects: ProjectRow;
  connections: ConnectionRow;
  scope_nodes: ScopeNodeRow;
  session_nodes: SessionNodeRow;
  active_sessions: SessionRow;
  recent_sessions: SessionRow;
  child_sessions: SessionRow;
  pending_approvals: PendingApprovalRow;
  grants: StoredGrantRow;
  scm_resources: ScmResourceRow;
  ui_slots: UiSlotRow;
};

const LANE_PRIMARY_KEYS: { readonly [L in UpdateLaneName]: keyof CliLaneRowMap[L] & string } = {
  kernel_meta: "id",
  projects: "projectId",
  connections: "id",
  scope_nodes: "id",
  session_nodes: "id",
  active_sessions: "sessionId",
  recent_sessions: "sessionId",
  child_sessions: "sessionId",
  pending_approvals: "approvalId",
  grants: "id",
  scm_resources: "id",
  ui_slots: "id",
};

const DEFAULT_LANE_TIMEOUT_MS = 5_000;

export function hasSubscribeLane(
  value: unknown,
): value is Pick<KernelHandle, "subscribeLane" | typeof Symbol.asyncDispose> {
  return (
    value !== null && typeof value === "object" && "subscribeLane" in value && typeof value.subscribeLane === "function"
  );
}

/** Subscribe to an Electric lane, wait for the initial snapshot delta, and return the materialized rows. */
export async function readLaneSnapshot<L extends UpdateLaneName>(
  handle: Pick<KernelHandle, "subscribeLane">,
  lane: L,
  params: UpdateLaneParamsMap[L],
  timeoutMs = DEFAULT_LANE_TIMEOUT_MS,
): Promise<CliLaneRowMap[L][]> {
  const keyField = LANE_PRIMARY_KEYS[lane];
  const rows = new Map<string, CliLaneRowMap[L]>();
  return await new Promise<CliLaneRowMap[L][]>((resolve, reject) => {
    let settled = false;
    let unsub: (() => void) | undefined;
    const cleanup = (): void => {
      clearTimeout(timer);
      if (unsub !== undefined) {
        const fn = unsub;
        unsub = undefined;
        fn();
      } else {
        queueMicrotask(() => {
          const fn = unsub;
          unsub = undefined;
          fn?.();
        });
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`timed out reading ${lane} lane`));
    }, timeoutMs);

    unsub = handle.subscribeLane(
      {
        subscriptionId: randomUUID(),
        lane,
        params,
      } as Parameters<KernelHandle["subscribeLane"]>[0],
      (delta: ShapeDeltaFrame) => {
        if (settled) return;
        if (delta.reset === true) rows.clear();
        for (const deleted of delta.deletes) {
          rows.delete(deleted);
        }
        for (const raw of delta.upserts) {
          const row = raw as CliLaneRowMap[L];
          const key = row[keyField];
          if (typeof key === "string" && key !== "") {
            rows.set(key, row);
          }
        }
        settled = true;
        cleanup();
        resolve([...rows.values()]);
      },
    );
  });
}
