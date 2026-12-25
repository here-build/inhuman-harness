/**
 * Host-side command inspection. The command is data, never shell source
 * for the child. `analysis_incomplete` is not one threat: intel-gap
 * (offline package lookup) is not a vote, nested-incomplete-only is
 * remainder ask, concrete rules and scanner error keep today's map.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";
import { access, chmod, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  findingSchema,
  mcpOutputSchema,
  outputSchema,
  type TirithFinding,
  type TirithMcpOutput,
  type TirithOutput,
} from "./schemas/tirith.js";
import { tirithUnits } from "./tirith-units.js";

export type TirithReport = {
  readonly action: "allow" | "warn" | "block" | "error";
  readonly findings: readonly TirithFinding[];
  readonly error?: string;
};

type ShellCheckOptions = { readonly cwd: string; readonly signal?: AbortSignal };
export type ShellChecker = (command: string, options: ShellCheckOptions) => Promise<TirithReport>;

const policyRoot = fileURLToPath(new URL("../tirith-policy/", import.meta.url));
const policyPath = path.join(policyRoot, ".tirith", "policy.yaml");
const codes = { allow: 0, warn: 2, block: 1 } as const;

export function parseTirithOutput(stdout: string, code: number | null): TirithOutput {
  const output = outputSchema.parse(JSON.parse(stdout) as unknown);
  if (codes[output.action] !== code) throw new Error(`Tirith verdict disagrees with exit code ${code}`);
  return output;
}

export function tirithFailure(error: unknown): TirithReport {
  return { action: "error", findings: [], error: error instanceof Error ? error.message : String(error) };
}

const INCOMPLETE_RULE = "analysis_incomplete";
const INTERNAL_COPY = /tirith|getvet\.sh|policy\.yaml|scan\.require|operator policy|capsule command|--suggest/i;
const BUDGET_NOTE = /nested body suffix omitted|bounded analysis|coverage gap/i;

const INCOMPLETE_MESSAGE =
  "Policy safeguards were unable to classify this shell script's safety. It may be correct to use, but it is too complex for static analysis; try to produce a simpler or more explicit shell script that will do the same thing.";

type TirithCoverage = "error" | "concrete" | "incomplete" | "intel-gap" | "none";

export function tirithCoverage(report: TirithReport): TirithCoverage {
  if (report.action === "error") return "error";
  if (report.findings.length === 0) return "none";
  if (report.findings.some((finding) => finding.rule_id !== INCOMPLETE_RULE)) return "concrete";
  if (report.findings.every(isIntelGapFinding)) return "intel-gap";
  return "incomplete";
}

function isIntelGapFinding(finding: TirithFinding): boolean {
  const evidence = finding.evidence ?? [];
  return evidence.length > 0 && evidence.every((item) => item.type === "threat_intel");
}

/** A block only when a finding is the attack itself. A coarse shape stays a question. */
const HARD_BLOCK = new Set([
  "pipe_to_interpreter",
  "curl_pipe_shell",
  "wget_pipe_shell",
  "httpie_pipe_shell",
  "xh_pipe_shell",
  "base64_decode_execute",
  "sudo_download_install",
  "reverse_shell",
  "proc_mem_access",
  "docker_remote_priv_esc",
  "plain_http_to_sink",
  "schemeless_to_sink",
  "insecure_tls_flags",
  "userinfo_trick",
  "non_ascii_hostname",
  "metadata_endpoint",
  "data_exfiltration",
  "dotfile_overwrite",
  "private_key_exposed",
  "sudo_shell_spawn",
  "sudo_env_preserve_sensitive",
  "sudo_tee_system_file",
  "sudo_recursive_perms_broad_path",
  "blast_writes_system_path",
  "blast_find_delete",
  "blast_rsync_delete",
  "wrapper_chain_too_deep",
]);

function hardBlock(report: TirithReport): boolean {
  return report.findings.some((finding) => HARD_BLOCK.has(finding.rule_id));
}

/**
 * Coarse shapes: a pattern that is often an attack and often a legitimate address (a LAN host, a
 * link shortener). They are soft-deny (class `attack-shape`): licensed per call, never remembered.
 */
const COARSE = new Set(["private_network_access", "shortened_url"]);

function coarseShape(report: TirithReport): boolean {
  return report.findings.some((finding) => COARSE.has(finding.rule_id));
}

type TirithFloor = "policyApprove" | "ask" | "deny" | "block";

/** Class of a Tirith vote: the scanner failing is a policy fault, anything else an attack shape. */
export function tirithClass(report: TirithReport): "attack-shape" | "policy-fault" {
  return tirithCoverage(report) === "error" ? "policy-fault" : "attack-shape";
}

export function tirithDisposition(report: TirithReport): TirithFloor {
  switch (tirithCoverage(report)) {
    case "error":
      return "block";
    case "intel-gap":
    case "none":
      return "policyApprove";
    case "incomplete":
      return "ask";
    case "concrete":
      if (report.action === "allow") return "policyApprove";
      if (report.action === "warn") return "ask";
      if (hardBlock(report)) return "block";
      return coarseShape(report) ? "deny" : "ask";
  }
}

/** Model-facing. Scanner identity stays in `policyEvidenceJson`. */
export function tirithMessage(report: TirithReport): string | null {
  switch (tirithCoverage(report)) {
    case "error":
      return "Policy safeguards could not inspect this command.";
    case "intel-gap":
    case "none":
      return null;
    case "incomplete":
      return withFragments(INCOMPLETE_MESSAGE, commandSnippets(report.findings));
    case "concrete": {
      const concrete = report.findings.filter((finding) => finding.rule_id !== INCOMPLETE_RULE);
      const parts = concrete.map(findingAdvice).filter((part) => part !== "");
      return parts.length === 0 ? null : parts.join("\n\n");
    }
  }
}

/** Classifier PIP. Concrete findings only — no-verdicts are not threats. */
export function tirithPolicyCut(report: TirithReport): string {
  if (tirithCoverage(report) !== "concrete") return "";
  return tirithMessage(report) ?? "";
}

export function parseTirithEvidence(json: string | null | undefined): TirithReport | null {
  if (json == null || json === "") return null;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isRecord(parsed)) return null;
    return asReport(parsed.tirith);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asReport(value: unknown): TirithReport | null {
  if (!isRecord(value)) return null;
  const action = value.action;
  if (action !== "allow" && action !== "warn" && action !== "block" && action !== "error") return null;
  if (!Array.isArray(value.findings)) return null;
  const findings: TirithFinding[] = [];
  for (const item of value.findings) {
    const parsed = findingSchema.safeParse(item);
    if (!parsed.success) return null;
    findings.push(parsed.data);
  }
  const error = value.error;
  return typeof error === "string" ? { action, findings, error } : { action, findings };
}

function findingAdvice(finding: TirithFinding): string {
  const body = modelSentences(finding.description) || modelSentences(finding.title);
  const snips = commandSnippets([finding]);
  const hit = finding.evidence?.find((item) => item.pattern != null && item.pattern !== "")?.pattern;
  const parts: string[] = [];
  if (body !== "") parts.push(body);
  if (snips.length > 0) parts.push(`This fragment:\n${snips.map((snip) => `  ${snip}`).join("\n")}`);
  if (hit !== undefined) parts.push(`Why: it matches ${hit}.`);
  switch (finding.rule_id) {
    case "interpreter_suspicious_inline_exec":
      parts.push(
        "Drop the spawn, socket, or eval, or move that part into a file and run the file. A one-liner that only computes is already allowed.",
      );
      break;
    case "mass_file_deletion":
      parts.push(
        "Delete fewer than three files in one step, or name the build directory you mean (node_modules, dist, target). Do not chain the rest into one command.",
      );
      break;
    default: {
      const rem = finding.remediation === undefined ? "" : modelSentences(finding.remediation);
      if (rem !== "" && rem !== body) parts.push(rem);
    }
  }
  return parts.join("\n");
}

function withFragments(lead: string, snips: readonly string[]): string {
  if (snips.length === 0) return lead;
  return `${lead}\n\nThis fragment could not be classified:\n${snips.map((snip) => `  ${snip}`).join("\n")}`;
}

function commandSnippets(findings: readonly TirithFinding[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const finding of findings) {
    for (const item of finding.evidence ?? []) {
      const text = item.matched ?? item.raw;
      if (text == null || text === "" || BUDGET_NOTE.test(text) || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
    }
  }
  return out;
}

function modelSentences(text: string): string {
  return text
    .split(/(?<=\.)\s+/)
    .filter((sentence) => sentence !== "" && !INTERNAL_COPY.test(sentence))
    .join(" ")
    .trim();
}

function binaryPath(): string {
  const require = createRequire(import.meta.url);
  const fromTirith = createRequire(require.resolve("tirith/package.json"));
  const platform = `${process.platform}-${process.arch}`;
  if (!["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"].includes(platform)) {
    throw new Error(`Unsupported Tirith platform: ${platform}`);
  }
  const root = path.dirname(fromTirith.resolve(`@sheeki03/tirith-${platform}/package.json`));
  return path.join(root, "bin", process.platform === "win32" ? "tirith.exe" : "tirith");
}

/** Do not inherit TIRITH*, loader injection, user allowlists, or project policy discovery. */
function scannerEnv(state: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    HOME: state,
    USERPROFILE: state,
    XDG_CONFIG_HOME: state,
    XDG_DATA_HOME: state,
    XDG_CACHE_HOME: state,
    APPDATA: state,
    LOCALAPPDATA: state,
    TIRITH_POLICY_ROOT: policyRoot,
    TIRITH_LOG: "0",
    TIRITH_OFFLINE: "1",
  };
  for (const name of ["PATH", "SystemRoot", "SYSTEMROOT", "WINDIR", "TMPDIR", "TEMP", "TMP"]) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  return env;
}

function joinTirithReports(reports: readonly TirithReport[]): TirithReport {
  const findings = reports.flatMap((report) => report.findings);
  if (reports.some((report) => report.action === "block")) return { action: "block", findings };
  const failed = reports.find((report) => report.action === "error");
  if (failed !== undefined) return { action: "error", findings, error: failed.error };
  if (reports.some((report) => report.action === "warn")) return { action: "warn", findings };
  return { action: "allow", findings };
}

const CHECK_TIMEOUT_MS = 5000;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_CONCURRENCY = 4;

type Refable = { ref?: () => void; unref?: () => void };

type PendingRequest = {
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort: () => void;
};

class TirithWorker {
  readonly #child: ChildProcess;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #onFatal: () => void;
  #nextId = 1;
  #buffer = "";
  #closed = false;
  readonly #ready: Promise<void>;

  constructor(binary: string, home: string, env: NodeJS.ProcessEnv, onFatal: () => void) {
    this.#onFatal = onFatal;
    this.#child = spawn(binary, ["mcp-server", "--quiet", "--unsafe-unsanitized-tool-output"], {
      cwd: home,
      env,
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
    });

    const stdout = this.#child.stdout;
    const stdin = this.#child.stdin;
    if (stdout == null || stdin == null) {
      this.#failAll(new Error("Tirith worker stdio unavailable"));
      this.#ready = Promise.reject(new Error("Tirith worker stdio unavailable"));
      this.#ready.catch(() => {});
      return;
    }

    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      this.#onData(chunk);
    });
    this.#child.on("error", (error) => {
      this.#failAll(error instanceof Error ? error : new Error(String(error)));
    });
    this.#child.on("exit", (code, signal) => {
      this.#failAll(new Error(`Tirith worker exited (${signal ?? code ?? "unknown"})`));
    });

    this.#ready = this.#request(
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "inhuman-harness", version: "1.0" },
      },
      undefined,
    ).then(() => undefined);
    this.#ready.catch(() => {});
  }

  get closed(): boolean {
    return this.#closed;
  }

  async checkCommand(command: string, signal: AbortSignal | undefined): Promise<TirithMcpOutput> {
    await this.#ready;
    signal?.throwIfAborted();
    const result = await this.#request(
      "tools/call",
      {
        name: "tirith_check_command",
        arguments: { command, shell: "posix" },
      },
      signal,
    );
    if (typeof result !== "object" || result === null || !("structuredContent" in result)) {
      throw new Error("Tirith worker returned no structuredContent");
    }
    return mcpOutputSchema.parse((result as { structuredContent: unknown }).structuredContent);
  }

  dispose(): void {
    if (this.#closed) return;
    this.#failAll(new Error("Tirith worker disposed"));
  }

  #setKeepAlive(active: boolean): void {
    const method = active ? "ref" : "unref";
    this.#child[method]();
    (this.#child.stdin as unknown as Refable | null)?.[method]?.();
    (this.#child.stdout as unknown as Refable | null)?.[method]?.();
  }

  #request(method: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(new Error("Tirith worker is closed"));
    }
    if (signal?.aborted) {
      const reason: unknown = signal.reason;
      return Promise.reject(reason instanceof Error ? reason : new Error(String(reason ?? "Aborted")));
    }

    const id = this.#nextId++;
    const stdin = this.#child.stdin;
    if (stdin == null || stdin.destroyed) {
      return Promise.reject(new Error("Tirith worker stdin closed"));
    }

    this.#setKeepAlive(true);

    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.#pending.get(id);
        if (entry === undefined) return;
        this.#pending.delete(id);
        clearTimeout(entry.timer);
        if (this.#pending.size === 0 && !this.#closed) {
          this.#setKeepAlive(false);
        }
        const reason: unknown = signal?.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason ?? "Aborted")));
      };

      const timer = setTimeout(() => {
        const entry = this.#pending.get(id);
        if (entry === undefined) return;
        this.#pending.delete(id);
        entry.cleanupAbort();
        const timeoutErr = new Error(`Tirith check timed out after ${CHECK_TIMEOUT_MS}ms`);
        reject(timeoutErr);
        this.#failAll(timeoutErr);
      }, CHECK_TIMEOUT_MS);
      timer.unref();

      const cleanupAbort = (): void => {
        signal?.removeEventListener("abort", onAbort);
      };

      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { resolve, reject, timer, cleanupAbort });

      try {
        stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        cleanupAbort();
        const err = error instanceof Error ? error : new Error(String(error));
        reject(err);
        this.#failAll(err);
      }
    });
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    if (Buffer.byteLength(this.#buffer, "utf8") > MAX_LINE_BYTES) {
      this.#failAll(new Error("Tirith worker output exceeded max buffer"));
      return;
    }
    let newlineIndex = this.#buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.#buffer.slice(0, newlineIndex).trim();
      this.#buffer = this.#buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.#handleLine(line);
      }
      if (this.#closed) return;
      newlineIndex = this.#buffer.indexOf("\n");
    }
  }

  #handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#failAll(new Error("Tirith worker emitted invalid JSON"));
      return;
    }
    if (typeof parsed !== "object" || parsed === null || !("id" in parsed)) return;
    const msg = parsed as { id?: unknown; result?: unknown; error?: { message?: string } };
    if (typeof msg.id !== "number") return;
    const entry = this.#pending.get(msg.id);
    if (entry === undefined) return;
    this.#pending.delete(msg.id);
    clearTimeout(entry.timer);
    entry.cleanupAbort();
    if (this.#pending.size === 0 && !this.#closed) {
      this.#setKeepAlive(false);
    }
    if (msg.error !== undefined) {
      entry.reject(new Error(msg.error.message ?? "Tirith worker JSON-RPC error"));
      return;
    }
    entry.resolve(msg.result);
  }

  #failAll(error: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#onFatal();
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.cleanupAbort();
      entry.reject(error);
    }
    this.#pending.clear();
    try {
      this.#child.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
}

let cachedBinary: string | undefined;
let policyChecked = false;
let sharedHome: string | undefined;
let sharedHomePending: Promise<string> | undefined;
let activeWorker: TirithWorker | undefined;
let exitHookRegistered = false;

let inFlight = 0;
const waiters: Array<() => void> = [];

function killActiveWorker(): void {
  const worker = activeWorker;
  activeWorker = undefined;
  worker?.dispose();
}

function acquireWorker(binary: string, home: string, env: NodeJS.ProcessEnv): TirithWorker {
  if (activeWorker !== undefined && !activeWorker.closed) {
    return activeWorker;
  }
  const worker = new TirithWorker(binary, home, env, () => {
    if (activeWorker === worker) activeWorker = undefined;
  });
  activeWorker = worker;
  return worker;
}

function cleanupSharedHomeSync(): void {
  killActiveWorker();
  const dir = sharedHome;
  sharedHome = undefined;
  sharedHomePending = undefined;
  if (dir !== undefined) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort process-exit cleanup
    }
  }
}

async function acquireSharedHome(): Promise<string> {
  if (sharedHome !== undefined) {
    try {
      await access(sharedHome);
      return sharedHome;
    } catch {
      sharedHome = undefined;
    }
  }
  sharedHomePending ??= (async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "harness-tirith-"));
    await chmod(dir, 0o700);
    sharedHome = dir;
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", cleanupSharedHomeSync);
    }
    return dir;
  })().finally(() => {
    sharedHomePending = undefined;
  });
  return sharedHomePending;
}

const TIRITH_UNIT_CACHE_MAX = 512;
const tirithUnitCache = new Map<string, TirithReport>();

function getCachedTirithUnit(unit: string): TirithReport | undefined {
  const hit = tirithUnitCache.get(unit);
  if (hit === undefined) return undefined;
  tirithUnitCache.delete(unit);
  tirithUnitCache.set(unit, hit);
  return hit;
}

function setCachedTirithUnit(unit: string, report: TirithReport): void {
  if (tirithUnitCache.size >= TIRITH_UNIT_CACHE_MAX) {
    const oldest = tirithUnitCache.keys().next().value;
    if (oldest !== undefined) tirithUnitCache.delete(oldest);
  }
  tirithUnitCache.set(unit, report);
}

export async function disposeTirithHome(): Promise<void> {
  killActiveWorker();
  tirithUnitCache.clear();
  if (sharedHomePending !== undefined) {
    try {
      await sharedHomePending;
    } catch {
      // creation failed; nothing to remove
    }
  }
  const dir = sharedHome;
  sharedHome = undefined;
  if (dir !== undefined) {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runWithSlot<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  if (inFlight >= MAX_CONCURRENCY) {
    await new Promise<void>((resolve, reject) => {
      const wake = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const index = waiters.indexOf(wake);
        if (index !== -1) waiters.splice(index, 1);
        const reason: unknown = signal?.reason;
        reject(reason instanceof Error ? reason : new Error(String(reason ?? "Aborted")));
      };
      waiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  inFlight += 1;
  try {
    signal?.throwIfAborted();
    return await fn();
  } finally {
    inFlight -= 1;
    const next = waiters.shift();
    if (next !== undefined) next();
  }
}

export const checkTirith: ShellChecker = async (command, { cwd, signal }) => {
  try {
    signal?.throwIfAborted();
    if (command.trim() === "") return { action: "allow", findings: [] };
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- caller-supplied working directory check
    const cwdInfo = await stat(cwd);
    if (!cwdInfo.isDirectory()) {
      throw new Error(`Working directory is not a directory: ${cwd}`);
    }
    const binary = (cachedBinary ??= binaryPath());
    if (!policyChecked) {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- fixed package asset, never caller input
      await realpath(policyPath);
      policyChecked = true;
    }
    const home = await acquireSharedHome();
    signal?.throwIfAborted();
    const env = scannerEnv(home);
    const uniqueUnits = [...new Set(tirithUnits(command))];
    const reports = await Promise.all(
      uniqueUnits.map((unit) => {
        const cached = getCachedTirithUnit(unit);
        if (cached !== undefined) return Promise.resolve(cached);
        return runWithSlot(signal, async () => {
          try {
            const worker = acquireWorker(binary, home, env);
            const output = await worker.checkCommand(unit, signal);
            if (!output.policy_path_used) {
              throw new Error("Tirith did not use the package-owned policy");
            }
            const report: TirithReport = { action: output.action, findings: output.findings };
            setCachedTirithUnit(unit, report);
            return report;
          } catch (error) {
            return tirithFailure(error);
          }
        });
      }),
    );
    return joinTirithReports(reports);
  } catch (error) {
    return tirithFailure(error);
  }
};
