import { createInterface } from "node:readline";

import { openExternalUrl } from "@inhuman.tools/harness-sdk";
import type { FlowAnswer, FlowResult, FlowStep } from "@inhuman.tools/rpc-core";

import type { Streams } from "./context.js";

export type CliFlowClient = {
  readonly submit: (input: { flowId: string; answer: FlowAnswer }) => Promise<FlowResult<unknown>>;
  readonly cancel: (input: { flowId: string }) => Promise<{ readonly cancelled: boolean }>;
};

export type CliFlowOptions = {
  readonly noBrowser?: boolean;
  readonly openBrowser?: (url: string) => void;
  readonly readLine?: (stdin: NodeJS.ReadStream) => Promise<string>;
  readonly formatOpenUrl?: (step: Extract<FlowStep, { kind: "open-url" }>) => void;
};

/** Read one trimmed line from `stdin`; returns empty string on closed/EOF stream. */
export async function readOptionalStdinLine(stdin: NodeJS.ReadStream): Promise<string> {
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      return line.trim();
    }
    return "";
  } finally {
    rl.close();
  }
}

/** Read one non-empty line from `stdin`; throws when EOF occurs with nothing read. */
export async function readRequiredStdinLine(stdin: NodeJS.ReadStream): Promise<string> {
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      return line.trim();
    }
    throw new Error("stdin closed");
  } finally {
    rl.close();
  }
}

/** Pre-call CLI confirmation prompt (`[y/N]`) on interactive TTYs. Non-TTY requires `--yes` (`-y`). */
export async function confirmCliAction(
  message: string,
  streams: Streams,
  options: { readonly yes?: boolean; readonly readLine?: (stdin: NodeJS.ReadStream) => Promise<string> } = {},
): Promise<boolean> {
  if (options.yes === true) return true;
  if (streams.stdin.isTTY !== true) {
    streams.stderr.write("pass --yes (-y) to confirm when stdin is not a TTY\n");
    return false;
  }
  streams.stderr.write(`${message} [y/N] `);
  const reader = options.readLine ?? readOptionalStdinLine;
  const reply = (await reader(streams.stdin)).trim().toLowerCase();
  return reply === "y" || reply === "yes";
}

function defaultFormatOpenUrl(
  step: Extract<FlowStep, { kind: "open-url" }>,
  streams: Streams,
  noBrowser: boolean,
): void {
  if (step.description !== undefined && step.description !== "" && step.code !== undefined && step.code !== "") {
    streams.stderr.write(`${step.description}:\n  ${step.url}\n`);
    streams.stderr.write(`Check that the page shows the code ${step.code}.\n`);
    streams.stderr.write("Waiting for approval...\n");
    return;
  }
  streams.stderr.write(`${step.url}\n`);
  if (step.code !== undefined && step.code !== "") {
    streams.stderr.write(`Check that the page shows the code ${step.code}.\n`);
  }
  if (noBrowser && step.input !== undefined) {
    streams.stderr.write(`${step.title ?? "Paste the full redirect URL"}:\n`);
  }
}

/**
 * Drive any `FlowResult<T>` returned by `control` / `local` procedures using typed `FlowStep`
 * prompts and `flow.{submit,cancel}`.
 */
export async function driveCliFlow<T>(
  initial: FlowResult<T>,
  flow: CliFlowClient,
  streams: Streams,
  options: CliFlowOptions = {},
): Promise<{ readonly status: "done"; readonly result: T } | { readonly status: "cancelled" }> {
  const noBrowser = options.noBrowser === true;
  const open = options.openBrowser ?? openExternalUrl;
  let current: FlowResult<unknown> = initial;

  while (current.status === "needs_input") {
    const flowId = current.flowId;
    let answer: FlowAnswer;
    try {
      answer = await answerFlowStep(current.step, streams, {
        noBrowser,
        open,
        readLine: options.readLine,
        formatOpenUrl: options.formatOpenUrl,
      });
    } catch (error) {
      await flow.cancel({ flowId }).catch(() => undefined);
      throw error;
    }
    current = await flow.submit({ flowId, answer });
  }

  if (current.status === "cancelled") {
    return { status: "cancelled" };
  }
  return { status: "done", result: current.result as T };
}

async function answerFlowStep(
  step: FlowStep,
  streams: Streams,
  opts: {
    readonly noBrowser: boolean;
    readonly open: (url: string) => void;
    readonly readLine?: (stdin: NodeJS.ReadStream) => Promise<string>;
    readonly formatOpenUrl?: (step: Extract<FlowStep, { kind: "open-url" }>) => void;
  },
): Promise<FlowAnswer> {
  switch (step.kind) {
    case "input": {
      const hint = step.description !== undefined && step.description !== "" ? `: ${step.description}` : "";
      streams.stderr.write(`${step.title}${hint}\n`);
      const reader = opts.readLine ?? (streams.stdin.isTTY === true ? readRequiredStdinLine : readOptionalStdinLine);
      const line = await reader(streams.stdin);
      return { kind: "text", input: line };
    }
    case "open-url": {
      if (opts.formatOpenUrl !== undefined) {
        opts.formatOpenUrl(step);
      } else {
        defaultFormatOpenUrl(step, streams, opts.noBrowser);
      }
      if (opts.noBrowser) {
        if (step.input !== undefined) {
          const reader = opts.readLine ?? readRequiredStdinLine;
          const line = (await reader(streams.stdin)).trim();
          if (line === "") throw new Error("redirect URL is empty");
          return { kind: "text", input: line };
        }
        return { kind: "opened", url: step.url };
      }
      opts.open(step.url);
      return { kind: "opened", url: step.url };
    }
    default: {
      const exhaustive: never = step;
      throw new Error(`unsupported flow step: ${String(exhaustive)}`);
    }
  }
}
