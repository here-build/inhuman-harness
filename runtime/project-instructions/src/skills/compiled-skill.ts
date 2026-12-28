/**
 * Resumable compiled-skill runner backed by Arrival 0.14.6's `RustExecSession`
 * and `SigmaStore` (`exportSigmaJson` / `importSigmaJson` / `resumeExec`).
 *
 * Upstream tool/prompt crossings completed before a `(human/ask ...)` gate are
 * recorded in `Σ` and replayed deterministically on resume with zero
 * re-execution; execution switches seamlessly to live mode right at the gate.
 */
import { EnvCapability, RustExecSession, toJS, type SchemeValue } from "@here.build/arrival";
import type { ExecOptions, RustExecSessionOptions } from "@here.build/arrival/wasm-host";

export interface CompiledSkillProgram {
  readonly name: string;
  readonly source: string;
  readonly regionId?: string;
  readonly capabilities?: readonly EnvCapability[];
}

export type CompiledSkillRunResult =
  | { readonly status: "completed"; readonly value: unknown; readonly sigmaJson: string }
  | { readonly status: "suspended"; readonly gateId: string; readonly prompt: string; readonly sigmaJson: string }
  | { readonly status: "failed"; readonly error: string; readonly sigmaJson: string };

export interface CompiledSkillRunOptions {
  readonly capabilities?: readonly EnvCapability[];
  readonly config?: object;
  readonly capabilityConfigs?: RustExecSessionOptions["capabilityConfigs"];
  readonly signal?: AbortSignal;
  readonly budgetMs?: number;
  readonly stepBudget?: number;
  readonly onCrossing?: ExecOptions["onCrossing"];
}

const HUMAN_ASK_OP = "human/ask";

class HumanGateSuspendError extends Error {
  readonly gateId: string;
  readonly prompt: string;

  constructor(gateId: string, prompt: string) {
    super(`Compiled skill suspended at human gate "${gateId}": ${prompt}`);
    this.name = "HumanGateSuspendError";
    this.gateId = gateId;
    this.prompt = prompt;
  }
}

interface PendingGateAnswer {
  available: boolean;
  readonly value: unknown;
}

function createHumanGateCapability(regionId: string, pendingAnswer?: PendingGateAnswer): EnvCapability {
  let gateOrdinal = 0;
  return EnvCapability.define("project-skills/human-gate", {
    symbols: (symbol, sz) => ({
      [HUMAN_ASK_OP]:
        symbol.rosetta`human/ask: suspend compiled skill execution for human input, or consume a resumed answer`(
          {
            input: [sz.string],
            inputRest: sz.dynamic,
            output: [sz.dynamic],
          },
          (first: string, ...rest: SchemeValue[]) => {
            gateOrdinal += 1;
            const second = rest.length > 0 ? toJS(rest[0]!) : undefined;
            const hasExplicitId = typeof second === "string";
            const gateId = hasExplicitId ? first : `${regionId}:gate:${gateOrdinal}`;
            const prompt = hasExplicitId ? second : first;

            if (pendingAnswer !== undefined && pendingAnswer.available) {
              pendingAnswer.available = false;
              return pendingAnswer.value;
            }
            throw new HumanGateSuspendError(gateId, prompt);
          },
        ),
    }),
  });
}

function resolveRegionId(program: CompiledSkillProgram): string {
  return program.regionId ?? `skill:${program.name}`;
}

function collectCapabilities(
  humanGateCap: EnvCapability,
  program: CompiledSkillProgram,
  opts?: CompiledSkillRunOptions,
): readonly EnvCapability[] {
  const out: EnvCapability[] = [humanGateCap];
  const seen = new Set<EnvCapability>(out);
  for (const cap of [...(program.capabilities ?? []), ...(opts?.capabilities ?? [])]) {
    if (!seen.has(cap)) {
      seen.add(cap);
      out.push(cap);
    }
  }
  return out;
}

/**
 * Strip a trailing suspended `(human/ask ...)` error entry from `SigmaStore` JSON
 * so `resumeExec` replays all completed upstream crossings from `Σ` and then
 * invokes `(human/ask ...)` live with the caller's answer instead of replaying
 * the suspension throw.
 */
function stripTrailingSuspendedGate(sigmaJson: string, regionId: string): string {
  try {
    const parsed = JSON.parse(sigmaJson) as {
      regions?: Record<string, Array<{ op?: unknown; raised?: unknown }>>;
    };
    const entries = parsed.regions?.[regionId];
    if (Array.isArray(entries) && entries.length > 0) {
      const last = entries[entries.length - 1];
      if (last !== undefined && last.op === HUMAN_ASK_OP && last.raised === true) {
        entries.pop();
        return JSON.stringify(parsed);
      }
    }
  } catch {
    // Return raw sigmaJson if it cannot be parsed.
  }
  return sigmaJson;
}

function safeExportSigma(session: RustExecSession): string {
  try {
    return session.exportSigmaJson();
  } catch {
    return "{}";
  }
}

function buildExecOpts(regionId: string, opts?: CompiledSkillRunOptions): ExecOptions {
  return {
    regionId,
    recordSigma: true,
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts?.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {}),
    ...(opts?.stepBudget !== undefined ? { stepBudget: opts.stepBudget } : {}),
    ...(opts?.onCrossing !== undefined ? { onCrossing: opts.onCrossing } : {}),
  };
}

/**
 * Run a compiled Scheme skill from scratch in a fresh `RustExecSession` with
 * `SigmaStore` recording enabled. Suspends cleanly if the skill invokes
 * `(human/ask ...)`, returning the exported `sigmaJson` for later resumption.
 */
export async function runCompiledSkill(
  program: CompiledSkillProgram,
  opts?: CompiledSkillRunOptions,
): Promise<CompiledSkillRunResult> {
  const regionId = resolveRegionId(program);
  const humanGateCap = createHumanGateCapability(regionId);
  const session = await RustExecSession.create({
    capabilities: collectCapabilities(humanGateCap, program, opts),
    ...(opts?.config !== undefined ? { config: opts.config } : {}),
    ...(opts?.capabilityConfigs !== undefined ? { capabilityConfigs: opts.capabilityConfigs } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts?.onCrossing !== undefined ? { onCrossing: opts.onCrossing } : {}),
  });

  try {
    const values = await session.exec(program.source, buildExecOpts(regionId, opts));
    const sigmaJson = session.exportSigmaJson();
    const value = values.length > 0 ? values[values.length - 1] : undefined;
    return { status: "completed", value, sigmaJson };
  } catch (error) {
    if (error instanceof HumanGateSuspendError) {
      const sigmaJson = stripTrailingSuspendedGate(safeExportSigma(session), regionId);
      return {
        status: "suspended",
        gateId: error.gateId,
        prompt: error.prompt,
        sigmaJson,
      };
    }
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      sigmaJson: safeExportSigma(session),
    };
  } finally {
    session.dispose();
  }
}

/**
 * Resume a previously suspended compiled skill in a brand-new `RustExecSession`
 * by importing `savedSigmaJson` and calling `resumeExec`. All upstream crossings
 * recorded before the gate replay deterministically from `Σ` with zero
 * re-execution; the suspended `(human/ask ...)` receives `gateAnswer` live and
 * execution continues from there.
 */
export async function resumeCompiledSkill(
  program: CompiledSkillProgram,
  savedSigmaJson: string,
  gateAnswer: unknown,
  opts?: CompiledSkillRunOptions,
): Promise<CompiledSkillRunResult> {
  const regionId = resolveRegionId(program);
  const humanGateCap = createHumanGateCapability(regionId, {
    available: true,
    value: gateAnswer,
  });
  const session = await RustExecSession.create({
    capabilities: collectCapabilities(humanGateCap, program, opts),
    ...(opts?.config !== undefined ? { config: opts.config } : {}),
    ...(opts?.capabilityConfigs !== undefined ? { capabilityConfigs: opts.capabilityConfigs } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts?.onCrossing !== undefined ? { onCrossing: opts.onCrossing } : {}),
  });

  try {
    session.importSigmaJson(stripTrailingSuspendedGate(savedSigmaJson, regionId));
    const outcome = await session.resumeExec(program.source, regionId, buildExecOpts(regionId, opts));
    const sigmaJson = session.exportSigmaJson();
    const value = outcome.values.length > 0 ? outcome.values[outcome.values.length - 1] : undefined;
    return { status: "completed", value, sigmaJson };
  } catch (error) {
    if (error instanceof HumanGateSuspendError) {
      const sigmaJson = stripTrailingSuspendedGate(safeExportSigma(session), regionId);
      return {
        status: "suspended",
        gateId: error.gateId,
        prompt: error.prompt,
        sigmaJson,
      };
    }
    return {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      sigmaJson: safeExportSigma(session),
    };
  } finally {
    session.dispose();
  }
}
