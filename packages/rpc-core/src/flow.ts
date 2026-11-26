import { z } from "zod";

import { flowProc } from "./meta.js";

const flowIdSchema = z.string().trim().min(1, "flowId is required");

/**
 * Typed interactive step emitted by a multi-step auth or adopt flow.
 * Replaces legacy serialized Scheme `UiDefinition` strings.
 */
export const flowStepSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("input"),
    title: z.string(),
    description: z.string().optional(),
    secret: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("open-url"),
    url: z.url(),
    title: z.string().optional(),
    description: z.string().optional(),
    code: z.string().optional(),
    input: z.enum(["text", "password"]).optional(),
  }),
]);
export type FlowStep = z.infer<typeof flowStepSchema>;

/** Closed union of user answers accepted by `flow.submit`. */
export const flowAnswerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), input: z.string() }).strict(),
  z.object({ kind: z.literal("opened"), url: z.string() }).strict(),
  z.object({ kind: z.literal("dismiss") }).strict(),
]);
export type FlowAnswer = z.infer<typeof flowAnswerSchema>;

/** Discriminated result wrapper returned by flow-capable procedures and `flow.submit`. */
export function flowResult<T extends z.ZodType>(resultSchema: T) {
  return z.discriminatedUnion("status", [
    z.object({ status: z.literal("done"), result: resultSchema }),
    z.object({ status: z.literal("cancelled") }),
    z.object({
      status: z.literal("needs_input"),
      flowId: flowIdSchema,
      expiresAtMs: z.number().int(),
      step: flowStepSchema,
    }),
  ]);
}

export type FlowResult<T> =
  | { readonly status: "done"; readonly result: T }
  | { readonly status: "cancelled" }
  | { readonly status: "needs_input"; readonly flowId: string; readonly expiresAtMs: number; readonly step: FlowStep };

export const flowSubmitInput = z
  .object({
    flowId: flowIdSchema,
    answer: flowAnswerSchema,
  })
  .strict();
export type FlowSubmitInput = z.infer<typeof flowSubmitInput>;

export const flowCancelInput = z
  .object({
    flowId: flowIdSchema,
  })
  .strict();
export type FlowCancelInput = z.infer<typeof flowCancelInput>;

export const flowCancelOutput = z.object({
  cancelled: z.boolean(),
});
export type FlowCancelOutput = z.infer<typeof flowCancelOutput>;

export const flowSubmitOutput = flowResult(z.unknown());
export type FlowSubmitOutput = z.infer<typeof flowSubmitOutput>;

export const flowContract = {
  submit: flowProc({
    target: "flow",
    method: "POST",
    path: "/flow/{flowId}/submit",
    summary: "Submit human input for an active multi-step auth/adopt flow",
    tag: "flow",
  })
    .input(flowSubmitInput)
    .output(flowSubmitOutput),
  cancel: flowProc({
    target: "flow",
    method: "POST",
    path: "/flow/{flowId}/cancel",
    summary: "Cancel an active multi-step auth/adopt flow",
    tag: "flow",
  })
    .input(flowCancelInput)
    .output(flowCancelOutput),
};

export type FlowContract = typeof flowContract;
