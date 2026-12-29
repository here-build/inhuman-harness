import type { FinishReason } from "./types.js";

export function repairFinish(
  mode: "pass" | "detect" | "repair" | "strict",
  finishIn: string | null | undefined,
  toolsFound: boolean,
): FinishReason {
  const clamped: FinishReason =
    finishIn === "length" || finishIn === "content_filter" || finishIn === "error" || finishIn === "aborted"
      ? finishIn
      : finishIn === "tool_calls"
        ? "tool_calls"
        : finishIn === "abort" || finishIn === "cancelled"
          ? "aborted"
          : "stop"; // null, "", eos_token, function_call, tool_use, unknown → stop
  if (mode === "pass" || mode === "detect") {
    return clamped;
  }
  // Terminal provider reasons win over toolsFound (audit-014 H1).
  // aborted/cancelled generation must not become tool_calls and execute mutators.
  if (clamped === "length" || clamped === "content_filter" || clamped === "error" || clamped === "aborted") {
    return clamped;
  }
  if (toolsFound) return "tool_calls";
  // clamped tool_calls but no tools → stop
  return "stop";
}
