import { z } from "zod";

import { pingFrameSchema, pongFrameSchema, presenceFrameSchema } from "./presence.js";
import { slotIdSchema } from "./ui.js";

/**
 * Durable Electric / LiveShape Update Lanes (12 lanes).
 * Presence and keepalive frames live separately in `./presence.js`.
 */

export const UPDATE_LANE_NAMES = [
  "kernel_meta",
  "projects",
  "connections",
  "scope_nodes",
  "session_nodes",
  "active_sessions",
  "recent_sessions",
  "child_sessions",
  "pending_approvals",
  "grants",
  "scm_resources",
  "ui_slots",
] as const;

export const updateLaneNameSchema = z.enum(UPDATE_LANE_NAMES);
export type UpdateLaneName = z.infer<typeof updateLaneNameSchema>;

const optKernel = z.string().trim().min(1).optional();

export const kernelMetaLaneParams = z.object({ kernelId: optKernel }).strict();
export const kernelMetaLaneParamsSchema = kernelMetaLaneParams;
export type KernelMetaLaneParams = z.infer<typeof kernelMetaLaneParams>;

export const projectsLaneParams = z.object({ kernelId: optKernel }).strict();
export const projectsLaneParamsSchema = projectsLaneParams;
export type ProjectsLaneParams = z.infer<typeof projectsLaneParams>;

export const connectionsLaneParams = z.object({ kernelId: optKernel }).strict();
export const connectionsLaneParamsSchema = connectionsLaneParams;
export type ConnectionsLaneParams = z.infer<typeof connectionsLaneParams>;

export const scopeNodesLaneParams = z.object({
  kernelId: optKernel,
  scopeId: z.string().trim().min(1, "scopeId is required"),
});
export const scopeNodesLaneParamsSchema = scopeNodesLaneParams;
export type ScopeNodesLaneParams = z.infer<typeof scopeNodesLaneParams>;

export const sessionNodesLaneParams = z.object({
  kernelId: optKernel,
  sessionId: z.string().trim().min(1, "sessionId is required"),
  tag: z.string().trim().min(1).optional(),
  isRoot: z.boolean().optional(),
});
export const sessionNodesLaneParamsSchema = sessionNodesLaneParams;
export type SessionNodesLaneParams = z.infer<typeof sessionNodesLaneParams>;

export const activeSessionsLaneParams = z.object({
  kernelId: optKernel,
  projectId: z.string().trim().min(1).optional(),
  workspacePath: z.string().trim().min(1).optional(),
});
export const activeSessionsLaneParamsSchema = activeSessionsLaneParams;
export type ActiveSessionsLaneParams = z.infer<typeof activeSessionsLaneParams>;

export const recentSessionsLaneParams = z.object({
  kernelId: optKernel,
  projectId: z.string().trim().min(1).optional(),
  workspacePath: z.string().trim().min(1).optional(),
  limit: z.number().int().positive().optional(),
  beforeMs: z.number().int().nonnegative().optional(),
});
export const recentSessionsLaneParamsSchema = recentSessionsLaneParams;
export type RecentSessionsLaneParams = z.infer<typeof recentSessionsLaneParams>;

export const childSessionsLaneParams = z.object({
  kernelId: optKernel,
  parentSessionId: z.string().trim().min(1, "parentSessionId is required"),
});
export const childSessionsLaneParamsSchema = childSessionsLaneParams;
export type ChildSessionsLaneParams = z.infer<typeof childSessionsLaneParams>;

export const pendingApprovalsLaneParams = z.object({
  kernelId: optKernel,
  sessionId: z.string().trim().min(1).optional(),
});
export const pendingApprovalsLaneParamsSchema = pendingApprovalsLaneParams;
export type PendingApprovalsLaneParams = z.infer<typeof pendingApprovalsLaneParams>;

export const grantsLaneParams = z.object({
  kernelId: optKernel,
  kind: z.enum(["grant", "ack"]).optional(),
  scope: z.enum(["session", "project", "bot", "global"]).optional(),
  scopeKey: z.string().optional(),
  sessionId: z.string().trim().min(1).optional(),
});
export const grantsLaneParamsSchema = grantsLaneParams;
export type GrantsLaneParams = z.infer<typeof grantsLaneParams>;

export const scmResourcesLaneParams = z.object({
  kernelId: optKernel,
  scope: z.enum(["kernel", "project"]).optional(),
  scopeId: z.string().trim().min(1).optional(),
  kind: z.enum(["policy", "bot", "command", "behavior", "skill"]).optional(),
});
export const scmResourcesLaneParamsSchema = scmResourcesLaneParams;
export type ScmResourcesLaneParams = z.infer<typeof scmResourcesLaneParams>;

export const uiSlotsLaneParams = z.object({
  kernelId: optKernel,
  sessionId: z.string().trim().min(1, "sessionId is required"),
  slotId: slotIdSchema.optional(),
});
export const uiSlotsLaneParamsSchema = uiSlotsLaneParams;
export type UiSlotsLaneParams = z.infer<typeof uiSlotsLaneParams>;

export const SESSION_VIEW_LANE_NAME = "session_view" as const;

export const sessionViewLaneParams = z.object({
  kernelId: optKernel,
  sessionId: z.string().trim().min(1, "sessionId is required"),
});
export const sessionViewLaneParamsSchema = sessionViewLaneParams;
export type SessionViewLaneParams = z.infer<typeof sessionViewLaneParams>;

export type UpdateLaneParamsMap = {
  kernel_meta: KernelMetaLaneParams;
  projects: ProjectsLaneParams;
  connections: ConnectionsLaneParams;
  scope_nodes: ScopeNodesLaneParams;
  session_nodes: SessionNodesLaneParams;
  active_sessions: ActiveSessionsLaneParams;
  recent_sessions: RecentSessionsLaneParams;
  child_sessions: ChildSessionsLaneParams;
  pending_approvals: PendingApprovalsLaneParams;
  grants: GrantsLaneParams;
  scm_resources: ScmResourcesLaneParams;
  ui_slots: UiSlotsLaneParams;
};

const subId = z.string().trim().min(1);
const optOffset = z.number().int().nonnegative().optional();

export const kernelMetaSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("kernel_meta"),
  params: kernelMetaLaneParams.default({}),
  offset: optOffset,
});
export type KernelMetaSubscribeFrame = z.infer<typeof kernelMetaSubscribeFrameSchema>;

export const projectsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("projects"),
  params: projectsLaneParams.default({}),
  offset: optOffset,
});
export type ProjectsSubscribeFrame = z.infer<typeof projectsSubscribeFrameSchema>;

export const connectionsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("connections"),
  params: connectionsLaneParams.default({}),
  offset: optOffset,
});
export type ConnectionsSubscribeFrame = z.infer<typeof connectionsSubscribeFrameSchema>;

export const scopeNodesSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("scope_nodes"),
  params: scopeNodesLaneParams,
  offset: optOffset,
});
export type ScopeNodesSubscribeFrame = z.infer<typeof scopeNodesSubscribeFrameSchema>;

export const sessionNodesSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("session_nodes"),
  params: sessionNodesLaneParams,
  offset: optOffset,
});
export type SessionNodesSubscribeFrame = z.infer<typeof sessionNodesSubscribeFrameSchema>;

export const activeSessionsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("active_sessions"),
  params: activeSessionsLaneParams.default({}),
  offset: optOffset,
});
export type ActiveSessionsSubscribeFrame = z.infer<typeof activeSessionsSubscribeFrameSchema>;

export const recentSessionsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("recent_sessions"),
  params: recentSessionsLaneParams.default({}),
  offset: optOffset,
});
export type RecentSessionsSubscribeFrame = z.infer<typeof recentSessionsSubscribeFrameSchema>;

export const childSessionsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("child_sessions"),
  params: childSessionsLaneParams,
  offset: optOffset,
});
export type ChildSessionsSubscribeFrame = z.infer<typeof childSessionsSubscribeFrameSchema>;

export const pendingApprovalsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("pending_approvals"),
  params: pendingApprovalsLaneParams.default({}),
  offset: optOffset,
});
export type PendingApprovalsSubscribeFrame = z.infer<typeof pendingApprovalsSubscribeFrameSchema>;

export const grantsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("grants"),
  params: grantsLaneParams.default({}),
  offset: optOffset,
});
export type GrantsSubscribeFrame = z.infer<typeof grantsSubscribeFrameSchema>;

export const scmResourcesSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("scm_resources"),
  params: scmResourcesLaneParams.default({}),
  offset: optOffset,
});
export type ScmResourcesSubscribeFrame = z.infer<typeof scmResourcesSubscribeFrameSchema>;

export const uiSlotsSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal("ui_slots"),
  params: uiSlotsLaneParams,
  offset: optOffset,
});
export type UiSlotsSubscribeFrame = z.infer<typeof uiSlotsSubscribeFrameSchema>;

export const sessionViewSubscribeFrameSchema = z.object({
  kind: z.literal("shape/subscribe"),
  subscriptionId: subId,
  lane: z.literal(SESSION_VIEW_LANE_NAME),
  params: sessionViewLaneParams,
  offset: optOffset,
});
export type SessionViewSubscribeFrame = z.infer<typeof sessionViewSubscribeFrameSchema>;

export const shapeSubscribeFrameSchema = z.discriminatedUnion("lane", [
  kernelMetaSubscribeFrameSchema,
  projectsSubscribeFrameSchema,
  connectionsSubscribeFrameSchema,
  scopeNodesSubscribeFrameSchema,
  sessionNodesSubscribeFrameSchema,
  activeSessionsSubscribeFrameSchema,
  recentSessionsSubscribeFrameSchema,
  childSessionsSubscribeFrameSchema,
  pendingApprovalsSubscribeFrameSchema,
  grantsSubscribeFrameSchema,
  scmResourcesSubscribeFrameSchema,
  uiSlotsSubscribeFrameSchema,
]);
export type ShapeSubscribeFrame = z.infer<typeof shapeSubscribeFrameSchema>;

export const shapeUnsubscribeFrameSchema = z.object({
  kind: z.literal("shape/unsubscribe"),
  subscriptionId: subId,
});
export type ShapeUnsubscribeFrame = z.infer<typeof shapeUnsubscribeFrameSchema>;

export const shapeDeltaFrameSchema = z.object({
  kind: z.literal("shape/delta"),
  subscriptionId: subId,
  offset: z.number().int().nonnegative(),
  upserts: z.array(z.record(z.string(), z.unknown())),
  deletes: z.array(z.string()),
  reset: z.boolean().optional(),
});
export type ShapeDeltaFrame = z.infer<typeof shapeDeltaFrameSchema>;

export const shapeFrameSchema = z.union([
  shapeSubscribeFrameSchema,
  shapeUnsubscribeFrameSchema,
  shapeDeltaFrameSchema,
]);
export type ShapeFrame = z.infer<typeof shapeFrameSchema>;

export const planeWireFrameSchema = z.union([shapeFrameSchema, presenceFrameSchema, pingFrameSchema, pongFrameSchema]);
export type PlaneWireFrame = z.infer<typeof planeWireFrameSchema>;
