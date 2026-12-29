import { execFile } from "node:child_process";

import {
  InhumanPlugin,
  joinTightenOnlyTier,
  SHELL_CHUNK_TOOL_NAME,
  type PolicyCallInput,
  type PolicyEnrichFinding,
  type PolicyEnrichInput,
  type PolicyEnrichResult,
  type PolicyProcessorResult,
  type PolicyTier,
  type TightenOnlyPolicyTier,
} from "@inhuman.tools/plugin-sdk";

export type TirithPolicyPluginOptions = {
  /** Explicit path or command name for the external `tirith` binary. Defaults to `process.env.TIRITH_BIN ?? "tirith"`. */
  readonly bin?: string;
  /** Subprocess timeout in milliseconds. Defaults to 5000. */
  readonly timeoutMs?: number;
};

type RawTirithEvidence = {
  readonly matched?: string;
  readonly raw?: string;
};

type RawTirithFinding = {
  readonly rule_id?: string;
  readonly severity?: string;
  readonly title?: string;
  readonly description?: string;
  readonly evidence?: readonly RawTirithEvidence[];
};

type RawTirithOutput = {
  readonly action?: string;
  readonly findings?: readonly RawTirithFinding[];
};

function extractShellCommand(input: unknown): string | null {
  if (typeof input === "string") return input;
  if (input != null && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    if (typeof rec.command === "string") return rec.command;
    if (typeof rec.cmd === "string") return rec.cmd;
  }
  return null;
}

function mapSeverity(raw: string | undefined): TightenOnlyPolicyTier {
  switch (raw?.toUpperCase()) {
    case "CRITICAL":
      return "block";
    case "HIGH":
      return "soft-deny";
    default:
      return "ask";
  }
}

function mapTirithOutput(raw: RawTirithOutput): PolicyEnrichResult {
  const action = raw.action?.toLowerCase();
  if (action === "allow" || action === undefined) {
    return {};
  }

  const rawFindings = Array.isArray(raw.findings) ? raw.findings : [];
  const findings: PolicyEnrichFinding[] = rawFindings.map((item) => {
    const subject = item.evidence?.[0]?.matched ?? item.evidence?.[0]?.raw;
    const title = item.title?.trim();
    const description = item.description?.trim();
    const message =
      title && description && description !== title
        ? `${title}: ${description}`
        : (title ?? description ?? "tirith policy finding");
    const ruleId = item.rule_id?.trim();
    return {
      ruleId: ruleId !== undefined && ruleId !== "" ? ruleId : "tirith",
      severity: mapSeverity(item.severity),
      message,
      ...(subject !== undefined && subject !== "" ? { subject } : {}),
    };
  });

  let tier: PolicyTier = "allow";
  switch (action) {
    case "block": {
      if (findings.length === 0) {
        tier = joinTightenOnlyTier(tier, "block");
      } else {
        let maxFromFindings: PolicyTier = "allow";
        for (const finding of findings) {
          maxFromFindings = joinTightenOnlyTier(maxFromFindings, finding.severity);
        }
        tier = maxFromFindings === "allow" ? "block" : maxFromFindings;
      }
      break;
    }
    case "soft-deny": {
      tier = joinTightenOnlyTier(tier, "soft-deny");
      break;
    }
    case "warn":
    case "ask": {
      tier = joinTightenOnlyTier(tier, "ask");
      break;
    }
    default:
      break;
  }

  if (tier === "allow") {
    return {};
  }

  const reason =
    findings.length > 0
      ? findings.map((f) => `[${f.ruleId}] ${f.message}`).join("; ")
      : `tirith flagged command (${action})`;

  return {
    tier,
    reason,
    ...(findings.length > 0 ? { findings } : {}),
  };
}

type ExecOutcome =
  | { readonly kind: "missing" }
  | { readonly kind: "output"; readonly stdout: string }
  | { readonly kind: "error"; readonly message: string };

function runTirithBinary(bin: string, command: string, timeoutMs: number, cwd?: string): Promise<ExecOutcome> {
  return new Promise((resolve) => {
    execFile(
      bin,
      ["check", "--json", "--", command],
      {
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
        ...(cwd === undefined ? {} : { cwd }),
      },
      (error, stdout) => {
        if (error !== null) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            resolve({ kind: "missing" });
            return;
          }
          if (typeof stdout === "string" && stdout.trim() !== "") {
            resolve({ kind: "output", stdout });
            return;
          }
          resolve({ kind: "error", message: error.message });
          return;
        }
        resolve({ kind: "output", stdout: typeof stdout === "string" ? stdout : "" });
      },
    );
  });
}

async function inspectShellWithTirith(
  call: PolicyEnrichInput,
  options: TirithPolicyPluginOptions,
  timeoutMs: number,
): Promise<PolicyEnrichResult> {
  if (call.tool !== SHELL_CHUNK_TOOL_NAME && call.tool !== "shell" && call.cluster !== "exec") {
    return {};
  }
  const command = extractShellCommand(call.input);
  if (command === null || command.trim() === "") {
    return {};
  }

  const bin = options.bin ?? process.env.TIRITH_BIN ?? "tirith";
  const outcome = await runTirithBinary(bin, command, timeoutMs, call.cwd);

  if (outcome.kind === "missing") {
    return {};
  }
  if (outcome.kind === "error") {
    return {
      tier: "ask",
      reason: `tirith check failed: ${outcome.message}`,
    };
  }
  if (outcome.stdout.trim() === "") {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(outcome.stdout);
    if (parsed == null || typeof parsed !== "object") {
      return {};
    }
    return mapTirithOutput(parsed as RawTirithOutput);
  } catch {
    return {
      tier: "ask",
      reason: "tirith returned invalid JSON output",
    };
  }
}

export function createTirithPolicyPlugin(options: TirithPolicyPluginOptions = {}): InhumanPlugin {
  const timeoutMs = options.timeoutMs ?? 5_000;

  return new InhumanPlugin({
    permissions: { subprocess: true },
    policyProcessors: [
      {
        name: "policy-tirith",
        tools: [SHELL_CHUNK_TOOL_NAME],
        process: async (call: PolicyCallInput): Promise<PolicyProcessorResult> => {
          const enriched = await inspectShellWithTirith(call, options, timeoutMs);
          if (enriched.tier === undefined) return { decision: "abstain" };
          const decision =
            enriched.tier === "block" ? "hard-block" : enriched.tier === "soft-deny" ? "soft-block" : "ask";
          return {
            decision,
            classes: ["attack-shape"],
            ...(enriched.reason === undefined ? {} : { reason: enriched.reason }),
            ...(enriched.findings === undefined ? {} : { findings: enriched.findings }),
          };
        },
      },
    ],
    enrichPolicy: (call: PolicyEnrichInput): Promise<PolicyEnrichResult> =>
      inspectShellWithTirith(call, options, timeoutMs),
  });
}

const defaultTirithPolicyPlugin: InhumanPlugin = createTirithPolicyPlugin();
export default defaultTirithPolicyPlugin;
