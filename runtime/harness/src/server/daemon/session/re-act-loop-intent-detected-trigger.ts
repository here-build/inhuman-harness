import { assessTextOnlyContinueIntern as runtimeAssessTextOnlyContinueIntern } from "@inhuman.tools/turn/runtime";

import { promptMessageOf } from "./prompt-message-of.js";

export function assessTextOnlyContinueIntern(
  opts: Parameters<typeof runtimeAssessTextOnlyContinueIntern>[0],
): ReturnType<typeof runtimeAssessTextOnlyContinueIntern> {
  return runtimeAssessTextOnlyContinueIntern({ ...opts, message: opts.message ?? promptMessageOf });
}
