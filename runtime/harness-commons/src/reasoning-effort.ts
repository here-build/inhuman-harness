/**
 * Closed reasoning-effort vocabulary shared across RPC planes, providers,
 * model resolution, and prompt execution.
 */
export const REASONING_EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
