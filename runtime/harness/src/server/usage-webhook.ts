import { runWithEgressPolicy } from "#harness/providers/ssrf.js";

export interface HarnessUsageEvent {
  readonly tenantId: string;
  readonly kernelId: string;
  readonly sessionId: string;
  readonly connectionId: string;
  readonly model: string;
  readonly purpose: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens?: number;
  readonly reasoningTokens?: number;
  readonly timestampMs: number;
}

export interface UsageWebhookReporterOptions {
  /** HTTP/HTTPS endpoint accepting `POST` JSON `{ events: HarnessUsageEvent[] }`. */
  readonly url: string;
  /** Optional bearer secret sent in `Authorization: Bearer <secret>`. */
  readonly secret?: string;
  /** HTTP timeout in ms (default: 5000). */
  readonly timeoutMs?: number;
  /** Flush interval in ms (default: 2000). */
  readonly flushIntervalMs?: number;
  /** Maximum batch size before immediate flush (default: 50). */
  readonly maxBatchSize?: number;
  /** Maximum queued events to protect memory if webhook is unreachable (default: 5000). */
  readonly maxQueueSize?: number;
  readonly fetch?: typeof globalThis.fetch;
  readonly onError?: (error: unknown) => void;
}

/**
 * Batched async usage reporter that forwards model token usage events to an external billing/telemetry webhook.
 */
export class UsageWebhookReporter {
  readonly #url: string;
  readonly #secret: string | undefined;
  readonly #timeoutMs: number;
  readonly #flushIntervalMs: number;
  readonly #maxBatchSize: number;
  readonly #maxQueueSize: number;
  readonly #fetchImpl: typeof globalThis.fetch;
  readonly #onError: ((error: unknown) => void) | undefined;

  readonly #queue: HarnessUsageEvent[] = [];
  #timer: NodeJS.Timeout | null = null;
  #inFlight: Promise<number> | null = null;
  #closed = false;

  constructor(options: UsageWebhookReporterOptions) {
    const parsed = new URL(options.url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`Invalid usage webhook protocol "${parsed.protocol}": expected http: or https:`);
    }
    this.#url = parsed.toString();
    this.#secret = options.secret?.trim() || undefined;
    this.#timeoutMs = Math.max(250, options.timeoutMs ?? 5_000);
    this.#flushIntervalMs = Math.max(50, options.flushIntervalMs ?? 2_000);
    this.#maxBatchSize = Math.max(1, options.maxBatchSize ?? 50);
    this.#maxQueueSize = Math.max(this.#maxBatchSize, options.maxQueueSize ?? 5_000);
    this.#fetchImpl = options.fetch ?? globalThis.fetch;
    this.#onError = options.onError;
  }

  record(event: HarnessUsageEvent): void {
    if (this.#closed) return;
    if (this.#queue.length >= this.#maxQueueSize) {
      this.#queue.shift();
    }
    this.#queue.push(event);
    if (this.#queue.length >= this.#maxBatchSize) {
      void this.flush().catch((err) => this.#onError?.(err));
      return;
    }
    if (this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        void this.flush().catch((err) => this.#onError?.(err));
      }, this.#flushIntervalMs);
      this.#timer.unref?.();
    }
  }

  async flush(): Promise<number> {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#inFlight !== null) {
      return await this.#inFlight;
    }
    if (this.#queue.length === 0) return 0;

    const batch = this.#queue.splice(0, this.#maxBatchSize);
    const send = this.#postBatch(batch).finally(() => {
      if (this.#inFlight === send) {
        this.#inFlight = null;
      }
      if (!this.#closed && this.#queue.length > 0 && this.#timer === null) {
        this.#timer = setTimeout(() => {
          this.#timer = null;
          void this.flush().catch((err) => this.#onError?.(err));
        }, this.#flushIntervalMs);
        this.#timer.unref?.();
      }
    });
    this.#inFlight = send;
    return await send;
  }

  async close(): Promise<void> {
    this.#closed = true;
    while (this.#queue.length > 0 || this.#inFlight !== null) {
      try {
        await this.flush();
      } catch (err) {
        this.#onError?.(err);
        break;
      }
    }
  }

  async #postBatch(events: readonly HarnessUsageEvent[]): Promise<number> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (this.#secret !== undefined) {
      headers.authorization = `Bearer ${this.#secret}`;
    }
    const response = await runWithEgressPolicy(undefined, () =>
      this.#fetchImpl(this.#url, {
        method: "POST",
        headers,
        body: JSON.stringify({ events }),
        signal: AbortSignal.timeout(this.#timeoutMs),
      }),
    );
    if (!response.ok) {
      throw new Error(`UsageWebhookReporter: HTTP ${response.status} from ${this.#url}`);
    }
    return events.length;
  }
}
