import { useEffect, useId, useRef, useState } from "react";
import { flowStepSchema, type FlowAnswer, type FlowResult, type FlowStep } from "@inhuman.tools/rpc-core/flow";

import { Button, buttonVariants } from "../primitives/button.js";
import { Disclosure, DisclosurePanel, FieldButton, Link, TextField, type TextFieldProps } from "../primitives/index.js";

/** Transport or credential classification of a provider connection failure. */
export type FailureKind = "auth" | "connection";

/** Normalized operator-facing summary for a connect or auth error. */
export interface ConnectFailure {
  readonly kind: FailureKind;
  readonly summary: string;
  /** The daemon's own line when the summary replaces it. */
  readonly detail: string | null;
}

/** Parameters required to initiate or reauthorize a completion or MCP connection. */
export interface ConnectStepStart {
  /** Existing connection id to reauthorize instead of adopting a new connection. */
  readonly reconnect?: string;
  readonly driver: string;
  readonly name: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  /** Optional MCP URL or command when adopting an MCP connection directly. */
  readonly mcpInput?: string;
}

/** Terminal payload returned when a connection create or reauth flow finishes. */
export interface ConnectFlowDone {
  readonly connectionId?: string;
  readonly authenticated?: boolean;
}

/** Typed HTTP oRPC v2 transport port driving multi-step connection adoption and authentication flows. */
export interface ConnectFlowPort {
  readonly startCreate: (start: ConnectStepStart) => Promise<FlowResult<ConnectFlowDone>>;
  readonly startAuth: (connectionId: string) => Promise<FlowResult<ConnectFlowDone>>;
  readonly submitFlow: (flowId: string, answer: FlowAnswer) => Promise<FlowResult<unknown>>;
  readonly cancelFlow: (flowId: string) => Promise<unknown>;
}

/** Already-active `needs_input` flow state used to resume an in-flight connection flow. */
export interface ConnectInitialFlow {
  readonly flowId: string;
  readonly step: FlowStep;
  readonly expiresAtMs?: number;
}

const AUTH_STATUS = /(?:^|\D)40[13](?:\D|$)/;
const GCP_KEY_MISMATCH = /google cloud \(vertex ai\) key|does not have the generative language api enabled/i;
const TIMEOUT = /\b(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b|\btimed?\s*out\b/i;
const REFUSED = /\bECONNREFUSED\b|connection refused/i;

/** Formats a daemon connection/auth failure into an actionable operator message. */
export function connectError(provider: string, message: string): ConnectFailure {
  const name = provider.trim() === "" ? "The provider" : provider.trim();
  const line = message.trim();
  if (line === "") return { kind: "connection", summary: `Couldn’t connect to ${name}.`, detail: null };
  const { kind, summary } = summaryFor(name, line);
  return { kind, summary, detail: summary === line ? null : line };
}

function summaryFor(name: string, line: string): { readonly kind: FailureKind; readonly summary: string } {
  if (GCP_KEY_MISMATCH.test(line)) return { kind: "auth", summary: line };
  if (AUTH_STATUS.test(line)) return { kind: "auth", summary: "The key was refused. Reconnect." };
  if (TIMEOUT.test(line)) return { kind: "connection", summary: `No answer from ${name}.` };
  if (REFUSED.test(line)) {
    return { kind: "connection", summary: `${name} didn’t answer on this machine. Check it’s running, then retry.` };
  }
  return { kind: "connection", summary: line };
}

/** Chooses HTML input type for redirect URLs vs pasted tokens/passwords in OAuth browser steps. */
export function openUrlFieldType(
  paste: string,
  input: "password" | "text" | null | undefined,
): "url" | "password" | "text" {
  if (paste !== "" && isRedirectAddress(paste)) return "url";
  if (input === "password") return "password";
  return "text";
}

function isRedirectAddress(paste: string): boolean {
  return /\b(?:address|url)\b/i.test(paste) && !/\b(?:key|token|secret|password)\b/i.test(paste);
}

type RenderStep = FlowStep | { readonly kind: "unknown" };

type StepState =
  | { readonly phase: "starting" }
  | { readonly phase: "form"; readonly flowId: string; readonly step: RenderStep }
  | { readonly phase: "waiting"; readonly step: RenderStep }
  | { readonly phase: "sending"; readonly step: RenderStep }
  | { readonly phase: "error"; readonly summary: string; readonly detail: string | null };

export interface ConnectStepBlockProps {
  readonly start: ConnectStepStart;
  readonly port: ConnectFlowPort;
  readonly initialFlow?: ConnectInitialFlow;
  readonly submitLabel?: string;
  readonly onDone: (id: string) => void;
  readonly onCancel: () => void;
}

/**
 * Multi-step provider connection / reauthorization wizard driven by typed oRPC v2 Flow callbacks.
 */
export function ConnectStepBlock({ start, port, initialFlow, submitLabel, onDone, onCancel }: ConnectStepBlockProps) {
  const [step, setStep] = useState<StepState>({ phase: "starting" });
  const root = useRef<HTMLDivElement>(null);
  const call = useRef(0);
  const held = useRef<string | null>(null);
  const mounted = useRef(false);
  const started = useRef(false);
  const latest = useRef({ port, onDone, onCancel, start, initialFlow });
  latest.current = { port, onDone, onCancel, start, initialFlow };

  const drop = (flowId: string): void => {
    latest.current.port.cancelFlow(flowId).catch(() => undefined);
  };
  const release = (): void => {
    const flowId = held.current;
    held.current = null;
    if (flowId != null) drop(flowId);
  };

  function advance(result: unknown, mine: number): void {
    const parsed = readFlowResult(result);
    const currentStart = latest.current.start;
    if (parsed == null) {
      held.current = null;
      setStep({
        phase: "error",
        ...connectError(currentStart.name, "The daemon gave an answer this page does not know."),
      });
      return;
    }
    switch (parsed.status) {
      case "needs_input": {
        const stale = (): boolean => mine !== call.current || !mounted.current;
        if (stale()) return drop(parsed.flowId);
        held.current = parsed.flowId;
        setStep({ phase: "form", flowId: parsed.flowId, step: parsed.step });
        return;
      }
      case "done": {
        held.current = null;
        const hasInitialFlow = latest.current.initialFlow != null;
        const id = doneIdOf(parsed.result, currentStart, hasInitialFlow);
        if (id != null) {
          latest.current.onDone(id);
        } else {
          setStep({
            phase: "error",
            ...connectError(currentStart.name, "The daemon gave an answer this page does not know."),
          });
        }
        return;
      }
      case "cancelled": {
        held.current = null;
        latest.current.onCancel();
        return;
      }
    }
  }

  function run(send: () => Promise<unknown>): void {
    const mine = (call.current += 1);
    void (async () => {
      try {
        const result = await send();
        if (mine !== call.current || !mounted.current) {
          const late = readFlowResult(result);
          if (late?.status === "needs_input") drop(late.flowId);
          return;
        }
        advance(result, mine);
      } catch (error) {
        if (mine !== call.current || !mounted.current) return;
        release();
        setStep({
          phase: "error",
          ...connectError(latest.current.start.name, error instanceof Error ? error.message : "Could not connect."),
        });
      }
    })();
  }

  const begin = (): void => {
    setStep({ phase: "starting" });
    const initial = latest.current.initialFlow;
    if (initial != null) {
      const mine = (call.current += 1);
      advance(
        {
          status: "needs_input",
          flowId: initial.flowId,
          expiresAtMs: initial.expiresAtMs ?? 0,
          step: initial.step,
        },
        mine,
      );
      return;
    }
    const currentStart = latest.current.start;
    const currentPort = latest.current.port;
    run(() =>
      currentStart.reconnect == null
        ? currentPort.startCreate(currentStart)
        : currentPort.startAuth(currentStart.reconnect),
    );
  };

  function answer(flowId: string, activeStep: RenderStep, reply: FlowAnswer): void {
    setStep({ phase: reply.kind === "opened" ? "waiting" : "sending", step: activeStep });
    run(() => port.submitFlow(flowId, reply));
  }

  function cancel(): void {
    call.current += 1;
    release();
    onCancel();
  }

  useEffect(() => {
    mounted.current = true;
    if (!started.current) {
      started.current = true;
      begin();
    }
    return () => {
      mounted.current = false;
      release();
    };
  }, []);

  const currentFormStep = step.phase === "form" ? step.step : null;
  useEffect(() => {
    root.current?.querySelector<HTMLElement>("[data-first]")?.focus();
  }, [step.phase, currentFormStep]);

  const cancelFirst = step.phase === "form" ? step.step.kind === "unknown" : step.phase !== "error";
  return (
    <div
      ref={root}
      className="connect-step"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        cancel();
      }}
    >
      {start.name.trim() === "" ? null : <h2 className="connect-heading">{start.name}</h2>}
      {step.phase === "starting" ? <Pending>Connecting…</Pending> : null}
      {step.phase === "form" ? (
        <FlowStepForm
          step={step.step}
          submitLabel={submitLabel}
          onAnswer={(reply) => answer(step.flowId, step.step, reply)}
        />
      ) : null}
      {step.phase === "waiting" ? <Pending>Waiting for the browser…</Pending> : null}
      {step.phase === "sending" ? <Pending>Connecting…</Pending> : null}
      {step.phase === "error" ? (
        <div className="link-notice" role="status">
          <span className="link-glyph" data-needs aria-hidden />
          <div className="link-text">
            <span>{step.summary}</span>
            {step.detail == null ? null : (
              <Disclosure className="connect-detail">
                <FieldButton slot="trigger" className="connect-detail-trigger">
                  Details
                </FieldButton>
                <DisclosurePanel className="connect-detail-panel mono">{step.detail}</DisclosurePanel>
              </Disclosure>
            )}
          </div>
          {initialFlow == null ? (
            <Button variant="secondary" data-first onClick={begin}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="connect-actions">
        <Button variant="secondary" data-first={cancelFirst ? "" : undefined} onClick={cancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Pending({ children }: { readonly children: string }) {
  return (
    <p className="link-notice" data-waiting="" role="status">
      <span className="link-glyph" data-waiting="" aria-hidden />
      <span className="link-text">{children}</span>
    </p>
  );
}

function FlowStepForm({
  step,
  submitLabel = "Connect",
  onAnswer,
}: {
  readonly step: RenderStep;
  readonly submitLabel?: string;
  readonly onAnswer: (reply: FlowAnswer) => void;
}) {
  const id = useId();
  const [text, setText] = useState("");
  useEffect(() => {
    setText("");
  }, [step]);

  const submit = (): void => {
    if (text !== "" || step.kind === "input") onAnswer({ kind: "text", input: text });
  };
  const enter: NonNullable<TextFieldProps["onKeyDown"]> = (event) => {
    event.continuePropagation();
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submit();
  };

  switch (step.kind) {
    case "open-url": {
      const description = step.description?.trim() ?? "";
      const code = step.code?.trim() ?? "";
      const rawTitle = step.title?.trim() ?? "";
      const pasteLabel = step.input !== undefined ? (rawTitle !== "" ? rawTitle : "Or paste it here") : "";
      const titleNote = step.input === undefined ? rawTitle : "";
      const showCode = code !== "" && !description.includes(code);
      return (
        <>
          {titleNote === "" ? null : <p className="connect-note">{titleNote}</p>}
          {description === "" ? null : <p className="connect-note">{description}</p>}
          {showCode ? (
            <p className="connect-note">
              Code: <code>{code}</code>
            </p>
          ) : null}
          <Link
            isCommand
            className={`${buttonVariants()} connect-command-link`}
            data-first
            href={step.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => onAnswer({ kind: "opened", url: step.url })}
          >
            Open
          </Link>
          {pasteLabel === "" ? null : (
            <div className="connect-field">
              <div className="connect-row">
                <TextField
                  id={`${id}-paste`}
                  label={pasteLabel}
                  className="connect-input"
                  type={openUrlFieldType(pasteLabel, step.input)}
                  autoComplete="off"
                  spellCheck={false}
                  value={text}
                  onChange={setText}
                  onKeyDown={enter}
                />
                <Button disabled={text === ""} onClick={submit}>
                  {submitLabel}
                </Button>
              </div>
            </div>
          )}
        </>
      );
    }
    case "input": {
      const description = step.description?.trim() ?? "";
      const label = step.title.trim() === "" ? "Input" : step.title;
      return (
        <div className="connect-field">
          {description === "" ? null : (
            <p className="connect-note" id={`${id}-note`}>
              {description}
            </p>
          )}
          <div className="connect-row">
            <TextField
              id={`${id}-input`}
              label={label}
              className="connect-input"
              ref={(node) => {
                node?.setAttribute("data-first", "");
              }}
              type={step.secret === true ? "password" : "text"}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={description === "" ? undefined : `${id}-note`}
              value={text}
              onChange={setText}
              onKeyDown={enter}
            />
            <Button onClick={submit}>{submitLabel}</Button>
          </div>
        </div>
      );
    }
    case "unknown":
      return (
        <p className="connect-note">
          Finish this in the terminal: <code>/connect</code>
        </p>
      );
  }
}

type ParsedFlowResult =
  | { readonly status: "done"; readonly result: unknown }
  | { readonly status: "cancelled" }
  | { readonly status: "needs_input"; readonly flowId: string; readonly step: RenderStep };

function readFlowResult(value: unknown): ParsedFlowResult | null {
  if (!isRecord(value)) return null;
  const status = own(value, "status");
  if (status === "cancelled") return { status: "cancelled" };
  if (status === "done" && Object.hasOwn(value, "result")) {
    return { status: "done", result: own(value, "result") };
  }
  if (status === "needs_input") {
    const flowId = own(value, "flowId");
    if (typeof flowId !== "string" || flowId.trim() === "") return null;
    const rawStep = own(value, "step");
    const parsedStep = flowStepSchema.safeParse(rawStep);
    if (!parsedStep.success) return { status: "needs_input", flowId, step: { kind: "unknown" } };
    if (parsedStep.data.kind === "open-url" && !isHttpUrl(parsedStep.data.url)) {
      return { status: "needs_input", flowId, step: { kind: "unknown" } };
    }
    return { status: "needs_input", flowId, step: parsedStep.data };
  }
  return null;
}

function doneIdOf(value: unknown, currentStart: ConnectStepStart, hasInitialFlow: boolean): string | null {
  if (!isRecord(value)) return null;
  const connectionId = own(value, "connectionId");
  if (typeof connectionId === "string" && connectionId.trim() !== "") return connectionId;
  const authenticated = own(value, "authenticated");
  if ((currentStart.reconnect != null || hasInitialFlow) && authenticated === true) {
    return currentStart.reconnect ?? "";
  }
  return null;
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim());
}

function isRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: object, key: string): unknown {
  if (!Object.hasOwn(value, key)) return undefined;
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}
