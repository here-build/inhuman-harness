/** Leftover honor path — see `drivers/mcp/actor.ts`. */
import { DemandIncomplete, ExpectationActor, type ExpectationDriver } from "@inhuman.tools/harness-model/expectations/driver";
import type { WebSearchExpectation } from "@inhuman.tools/harness-model";

import type { WebSearchDriverConnection } from "./connection.js";

export class WebSearchActor extends ExpectationActor<WebSearchExpectation> {
  constructor(
    expectation: WebSearchExpectation,
    readonly web: WebSearchDriverConnection,
  ) {
    super(expectation, web as ExpectationDriver<WebSearchExpectation>);
  }

  protected async run(): Promise<void> {
    // A live-sync delta can reconcile a scalar accessor to undefined (the constructor
    // coerces undefined to the "" default, the in-place reconcile does not). Read
    // defensively so a missing query demands "query" instead of crashing on .trim().
    const query = (this.expectation.query ?? "").trim();
    DemandIncomplete.invariant(query !== "", "query");
    if (this.signal.aborted) return;
    const result = await this.web.webSearch({
      query,
      limit: this.expectation.limit,
      signal: this.signal,
    });
    // Abort after the interned call: complete() still SETTLEs and wins over cancel.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- leftover honor, same as Grok/MCP
    if (this.signal.aborted) return;
    this.complete(result);
  }
}
