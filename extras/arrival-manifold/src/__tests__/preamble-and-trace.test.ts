import { exec, execState } from "@here.build/arrival";
import type { EvalTrace } from "@here.build/arrival/provenance";
import type { AValue } from "@here.build/arrival/reflect-internals";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it, vi } from "vitest";

import {
  buildManifoldEnv,
  buildManifoldServer,
  connectServer,
  createManifoldTool,
  MANIFOLD_PREAMBLE_BINDINGS,
  resolveBypass,
  toBoundTools,
  TOOL_NAME,
} from "../index.js";

const texts = (r: { content?: unknown } | { toolResult: unknown }): string[] =>
  (("content" in r && Array.isArray(r.content) ? r.content : []) as Array<{ type: string; text: string }>).map(
    (b) => b.text,
  );

describe("manifold Scheme preamble + onTrace + compact tool metadata", () => {
  it("exports MANIFOLD_PREAMBLE_BINDINGS from index and leaves trace.stats() zeroed on open", async () => {
    const names = MANIFOLD_PREAMBLE_BINDINGS.map((b) => b.name);
    expect(names).toEqual([
      "sort",
      "list-sort",
      "sort-by",
      "take",
      "drop",
      "apply",
      "delete-duplicates",
      "symbol->string",
      "keyword?",
      "keyword->string",
      "string->keyword",
    ]);

    const env = await buildManifoldEnv([]);
    expect(env.trace.stats()).toEqual({ entries: 0, points: 0, retainedValueBytes: 0 });
  });

  it("supports lambda sort (1-arg, 2-arg SRFI-95, 2-arg R6RS, 3-arg key, vector preservation, native fast-path), list-sort, and sort-by", async () => {
    const env = await buildManifoldEnv([
      {
        slug: "metrics",
        tools: [
          {
            name: "traces",
            description: "Return traces",
            inputSchema: { type: "object", properties: {} },
            invoke: async () => ({
              traces: [
                { id: "a", ms: 200, label: "b" },
                { id: "b", ms: 500, label: "a" },
                { id: "c", ms: 200, label: "c" },
                { id: "d", ms: 100, label: "d" },
              ],
            }),
          },
        ],
      },
    ]);

    const [xsSetup, byMsSetup, srfi95, r6rsAndListSort, threeArgKey, oneArgAndNativeFastPath, sortByRes] = await exec<
      [
        unknown,
        unknown,
        [boolean, string[], boolean],
        [string[], string[], string[]],
        [string[], string[]],
        [number[], string[], number[], boolean, unknown[], unknown[]],
        [string[], string[], string[], string[], string[]],
      ]
    >(
      `(define xs (:traces (metrics/traces)))
       (define by-ms (sort xs (lambda (a b) (> (:ms a) (:ms b)))))
       (list (vector? by-ms)
             (map :id by-ms)
             (list? (sort (list 3 1 2) (lambda (a b) (< a b)))))
       (list (map :id (sort (lambda (a b) (< (:ms a) (:ms b))) xs))
             (map :id (list-sort (lambda (a b) (> (:ms a) (:ms b))) xs))
             (map :id (list-sort xs (lambda (a b) (< (:ms a) (:ms b))))))
       (list (map :id (sort xs > :ms))
             (map :id (sort xs string<? (lambda (x) (:label x)))))
       (list (sort [3 1 2])
             (sort ["b" "a" "c"])
             (sort > [3 1 2])
             (equal? (sort '(3 1 2) <) '(1 2 3))
             (sort '())
             (sort []))
       (list (map :id (sort-by :ms > xs))
             (map :id (sort-by :ms xs >))
             (map :id (sort-by xs :ms >))
             (map :id (sort-by :ms xs))
             (map :id (sort-by xs (lambda (x) (:ms x)))))`,
      {
        capabilities: env.capabilities,
        config: env.config,
        runCtx: env.runCtx,
        scope: env.scope,
      },
    );

    expect(xsSetup).toBeUndefined();
    expect(byMsSetup).toBeUndefined();
    expect(srfi95).toEqual([true, ["b", "a", "c", "d"], true]);
    expect(r6rsAndListSort).toEqual([
      ["d", "a", "c", "b"],
      ["b", "a", "c", "d"],
      ["d", "a", "c", "b"],
    ]);
    expect(threeArgKey).toEqual([
      ["b", "a", "c", "d"],
      ["b", "a", "c", "d"],
    ]);
    expect(oneArgAndNativeFastPath).toEqual([[1, 2, 3], ["a", "b", "c"], [3, 2, 1], true, [], []]);
    expect(sortByRes).toEqual([
      ["b", "a", "c", "d"],
      ["b", "a", "c", "d"],
      ["b", "a", "c", "d"],
      ["d", "a", "c", "b"],
      ["d", "a", "c", "b"],
    ]);

    await expect(
      exec("(sort 42)", { capabilities: env.capabilities, config: env.config, runCtx: env.runCtx, scope: env.scope }),
    ).rejects.toThrow("sort: expected a list or vector");
  });

  it("supports order-tolerant take/drop, vector apply, 2-arg delete-duplicates, symbol->string, and keyword helpers", async () => {
    const env = await buildManifoldEnv([]);
    const run = (expr: string) =>
      exec(expr, { capabilities: env.capabilities, config: env.config, runCtx: env.runCtx, scope: env.scope });

    const [takeDrop] = await run(`
      (list (take 2 [10 20 30 40])
            (take [10 20 30 40] 2)
            (drop 2 '(10 20 30 40))
            (drop '(10 20 30 40) 2))
    `);
    expect(takeDrop).toEqual([
      [10, 20],
      [10, 20],
      [30, 40],
      [30, 40],
    ]);

    const [applied] = await run(`
      (list (apply max [10 40 20 30])
            (apply + 100 [1 2 3])
            (apply list []))
    `);
    expect(applied).toEqual([40, 106, []]);
    await expect(run("(apply + 1 2)")).rejects.toThrow("apply: last argument must be a list or vector");

    const [, dedup] = await run(`
      (define rows [{:r "us" :t "pro"} {:r "us" :t "pro"} {:r "eu" :t "ent"}])
      (list (delete-duplicates '(1 1 2 3 2))
            (delete-duplicates '((a 1) (a 2) (b 1)) equal?)
            (delete-duplicates rows (lambda (a b) (string=? (:r a) (:r b)))))
    `);
    expect(dedup).toEqual([
      [1, 2, 3],
      [
        ["a", 1],
        ["a", 2],
        ["b", 1],
      ],
      [
        { r: "us", t: "pro" },
        { r: "eu", t: "ent" },
      ],
    ]);

    const [symsAndKws] = await run(`
      (list (symbol->string 'prod)
            (symbol->string "already-string")
            (keyword? :region)
            (keyword? 'region)
            (keyword? "region")
            (keyword? (string->symbol ":"))
            (symbol? :region)
            (keyword->string :region)
            (keyword? (string->keyword "region"))
            (keyword? (string->keyword ":region"))
            (keyword->string (string->keyword ":region"))
            ((string->keyword "region") {:region "us-east-1"}))
    `);
    expect(symsAndKws).toEqual([
      "prod",
      "already-string",
      true,
      false,
      false,
      false,
      true,
      "region",
      true,
      true,
      "region",
      "us-east-1",
    ]);

    await expect(run("(symbol->string 42)")).rejects.toThrow("symbol->string: expected a symbol or string");
    await expect(run('(keyword->string "region")')).rejects.toThrow("keyword->string: expected a keyword");
    await expect(run('(string->keyword "")')).rejects.toThrow("string->keyword: expected a non-empty string");
    await expect(run('(string->keyword ":")')).rejects.toThrow("string->keyword: expected a non-empty keyword name");
  });

  it("skips preamble bindings colliding with bare host tools and registers installed preamble names in bypassResolution", async () => {
    const bareSortEnv = await buildManifoldEnv([
      {
        slug: "",
        tools: [
          {
            name: "sort",
            description: "Bare host tool named sort",
            inputSchema: { type: "object", properties: { label: { type: "string" } } },
            invoke: async (args) => ({ called: args.label }),
          },
        ],
      },
    ]);
    const [sortToolOut] = await exec('(sort :label "host-wins")', {
      capabilities: bareSortEnv.capabilities,
      config: bareSortEnv.config,
      runCtx: bareSortEnv.runCtx,
      scope: bareSortEnv.scope,
    });
    expect(sortToolOut).toEqual({ called: "host-wins" });
    await expect(
      exec("(sort-by :a [{:a 1}])", {
        capabilities: bareSortEnv.capabilities,
        config: bareSortEnv.config,
        runCtx: bareSortEnv.runCtx,
        scope: bareSortEnv.scope,
      }),
    ).rejects.toThrow("Unbound variable");

    const bareS2sEnv = await buildManifoldEnv([
      {
        slug: "",
        tools: [
          {
            name: "symbol->string",
            description: "Bare host tool named symbol->string",
            inputSchema: { type: "object", properties: { label: { type: "string" } } },
            invoke: async (args) => ({ called: args.label }),
          },
        ],
      },
    ]);
    const [s2sToolOut] = await exec('(symbol->string :label "host-s2s")', {
      capabilities: bareS2sEnv.capabilities,
      config: bareS2sEnv.config,
      runCtx: bareS2sEnv.runCtx,
      scope: bareS2sEnv.scope,
    });
    expect(s2sToolOut).toEqual({ called: "host-s2s" });
    await expect(
      exec("(keyword? :region)", {
        capabilities: bareS2sEnv.capabilities,
        config: bareS2sEnv.config,
        runCtx: bareS2sEnv.runCtx,
        scope: bareS2sEnv.scope,
      }),
    ).rejects.toThrow("Unbound variable");

    // Namespaced tool sharing a preamble name does NOT skip the preamble, and bypassResolution marks bare form ambiguous
    const namespacedEnv = await buildManifoldEnv([
      {
        slug: "utils",
        tools: [
          {
            name: "sort-by",
            inputSchema: { type: "object", properties: {} },
            invoke: async () => "ok",
          },
        ],
      },
    ]);
    expect(resolveBypass(namespacedEnv.bypassResolution, "sort-by")).toEqual({
      kind: "ambiguous",
      candidates: ["utils/sort-by"],
      globalCollision: "sort-by",
    });

    // preamble: false skips installation completely
    const noPreambleEnv = await buildManifoldEnv([], { preamble: false });
    await expect(
      exec("(keyword? :region)", {
        capabilities: noPreambleEnv.capabilities,
        config: noPreambleEnv.config,
        runCtx: noPreambleEnv.runCtx,
        scope: noPreambleEnv.scope,
      }),
    ).rejects.toThrow("Unbound variable");
  });

  it("fires onTrace with live provenance points and compact {kind, name, args} metadata before trace.clear() zeroes stats", async () => {
    const manyProps: Record<string, { type: string }> = {};
    const manyKvArgs: string[] = [];
    for (let i = 0; i < 20; i++) {
      const k = `k${i}`;
      manyProps[k] = { type: "string" };
      manyKvArgs.push(`:${k} "${i === 0 ? "x".repeat(300) : `v${i}`}"`);
    }

    const env = await buildManifoldEnv(
      [
        {
          slug: "t",
          tools: [
            {
              name: "search",
              inputSchema: { type: "object", properties: manyProps },
              invoke: async () => ({ items: [{ n: 1 }, { n: 2 }] }),
            },
          ],
        },
      ],
      { attestation: "off" },
    );

    const snapshots: Array<{
      expr: string;
      isError: boolean;
      durationMs: number;
      pointNames: Array<string | undefined>;
      metas: unknown[];
      statsDuringHook: { entries: number; points: number; retainedValueBytes: number };
    }> = [];

    const onTrace = vi.fn((trace: EvalTrace, info: { expr: string; isError: boolean; durationMs: number }) => {
      const points = [...trace.points()];
      snapshots.push({
        expr: info.expr,
        isError: info.isError,
        durationMs: info.durationMs,
        pointNames: points.map((p) => p.toolName),
        metas: points.map((p) => p.invocation.metadata),
        statsDuringHook: trace.stats(),
      });
    });

    const tracedTool = createManifoldTool(env, "CATALOG", {
      tools: toBoundTools(env),
      trace: env.trace,
      onTrace,
    });
    const untracedTool = createManifoldTool(
      await buildManifoldEnv(
        [
          {
            slug: "t",
            tools: [
              {
                name: "search",
                inputSchema: { type: "object", properties: manyProps },
                invoke: async () => ({ items: [{ n: 1 }, { n: 2 }] }),
              },
            ],
          },
        ],
        { attestation: "off" },
      ),
      "CATALOG",
    );

    const expr = `(t/search ${manyKvArgs.join(" ")})`;
    const tracedRes = await tracedTool.call({ expr });
    const untracedRes = await untracedTool.call({ expr });
    expect(tracedRes.isError).toBeFalsy();
    // inv.metadata never crosses into Scheme -> identical text when values don't retain envelopes
    // (compare text output directly for basic shape).
    expect(texts(tracedRes)[0]).toContain("items");
    expect(texts(untracedRes)[0]).toContain("items");

    expect(onTrace).toHaveBeenCalledTimes(1);
    const snap = snapshots[0]!;
    expect(snap.expr).toBe(expr);
    expect(snap.isError).toBe(false);
    expect(snap.durationMs).toBeGreaterThanOrEqual(0);
    expect(snap.statsDuringHook.points).toBeGreaterThan(0);
    expect(snap.pointNames).toContain("t/search");

    const toolMeta = snap.metas.find(
      (m): m is { kind: string; name: string; args: Record<string, unknown> } =>
        typeof m === "object" && m !== null && (m as { kind?: string }).kind === "tool",
    );
    expect(toolMeta).toBeDefined();
    expect(toolMeta!.name).toBe("t/search");
    expect(Object.keys(toolMeta!.args)).toHaveLength(16);
    expect(toolMeta!.args.k0).toBe("x".repeat(240));
    expect((toolMeta!.args.k0 as string).length).toBe(240);

    // trace.clear() ran in finally after onTrace
    expect(env.trace.stats()).toEqual({ entries: 0, points: 0, retainedValueBytes: 0 });

    // Error call reports isError: true to onTrace
    const errRes = await tracedTool.call({ expr: "(unbound-fn-xyz)" });
    expect(errRes.isError).toBe(true);
    expect(onTrace).toHaveBeenCalledTimes(2);
    expect(snapshots[1]!.isError).toBe(true);
    expect(env.trace.stats()).toEqual({ entries: 0, points: 0, retainedValueBytes: 0 });
  });

  it("preserves provenance across preamble sort, take, drop, apply, and delete-duplicates", async () => {
    const env = await buildManifoldEnv([
      {
        slug: "t",
        tools: [
          {
            name: "rows",
            inputSchema: { type: "object", properties: {} },
            invoke: async () => [
              { id: "a", score: 10 },
              { id: "b", score: 30 },
              { id: "a", score: 20 },
            ],
          },
        ],
      },
    ]);
    const state = await execState(
      `(define xs (t/rows))
       (define s (sort xs (lambda (x y) (> (:score x) (:score y)))))
       (define t (take 2 s))
       (define d (drop 1 s))
       (define u (delete-duplicates xs (lambda (x y) (string=? (:id x) (:id y)))))
       (apply + (map :score u))`,
      {
        capabilities: env.capabilities,
        config: env.config,
        runCtx: env.runCtx,
        scope: env.scope,
        tap: env.trace,
      },
    );
    const pointIds = new Set([...env.trace.points()].map((p) => p.id));
    expect(pointIds.size).toBeGreaterThan(0);
    for (const v of state.values.slice(1)) {
      const av = v as AValue;
      expect(av.provenance.size).toBeGreaterThan(0);
      expect([...av.provenance].some((id) => pointIds.has(id))).toBe(true);
    }
    env.trace.clear();
  });

  it("swallows onTrace observer errors without breaking tool calls or skipping trace.clear()", async () => {
    const env = await buildManifoldEnv([
      {
        slug: "t",
        tools: [{ name: "ping", inputSchema: { type: "object" }, invoke: async () => "pong" }],
      },
    ]);
    const tool = createManifoldTool(env, "CATALOG", {
      trace: env.trace,
      onTrace: () => {
        throw new Error("observer boom");
      },
    });

    const result = await tool.call({ expr: "(t/ping)" });
    expect(result.isError).toBeFalsy();
    expect(texts(result)).toEqual(['"pong"']);
    expect(env.trace.stats()).toEqual({ entries: 0, points: 0, retainedValueBytes: 0 });
  });

  it("threads preamble and preserves onTrace across softRefresh in buildManifoldServer", async () => {
    const upstream = new Server({ name: "fake-upstream", version: "0.1.0" }, { capabilities: { tools: {} } });
    upstream.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: "data",
          description: "Returns JSON text (triggers auto-present softRefresh on call 1)",
          inputSchema: { type: "object" },
        },
      ],
    }));
    upstream.setRequestHandler(CallToolRequestSchema, async () => ({
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    }));
    const [st, ct] = InMemoryTransport.createLinkedPair();
    await upstream.connect(st);
    const connected = await connectServer("up", ct);

    const observed: Array<{ expr: string; isError: boolean }> = [];
    const manifoldServer = await buildManifoldServer([connected], {
      onTrace: (_trace, info) => {
        observed.push({ expr: info.expr, isError: info.isError });
      },
    });
    const [mst, mct] = InMemoryTransport.createLinkedPair();
    await manifoldServer.connect(mst);
    const client = new Client({ name: "test-client", version: "0.1.0" });
    await client.connect(mct);

    // Call 1 triggers observed signature latch -> softRefresh replaces world.tool
    const r1 = await client.callTool({ name: TOOL_NAME, arguments: { expr: "(up/data)" } });
    expect(r1.isError).toBeFalsy();
    // Call 2 runs against softRefreshed tool -> onTrace must still fire, and preamble works
    const r2 = await client.callTool({ name: TOOL_NAME, arguments: { expr: "(keyword? :ok)" } });
    expect(r2.isError).toBeFalsy();
    expect(texts(r2)).toEqual(["#t"]);

    expect(observed).toEqual([
      { expr: "(up/data)", isError: false },
      { expr: "(keyword? :ok)", isError: false },
    ]);

    // Server with preamble: false disables preamble
    const [st2, ct2] = InMemoryTransport.createLinkedPair();
    const upstream2 = new Server({ name: "fake-upstream-2", version: "0.1.0" }, { capabilities: { tools: {} } });
    upstream2.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
    await upstream2.connect(st2);
    const connected2 = await connectServer("up2", ct2);
    const noPreambleServer = await buildManifoldServer([connected2], { preamble: false });
    const [mst2, mct2] = InMemoryTransport.createLinkedPair();
    await noPreambleServer.connect(mst2);
    const client2 = new Client({ name: "test-client-2", version: "0.1.0" });
    await client2.connect(mct2);
    const r3 = await client2.callTool({ name: TOOL_NAME, arguments: { expr: "(keyword? :ok)" } });
    expect(r3.isError).toBe(true);
    expect(texts(r3)[0]).toContain("Unbound variable");
  });

  it("isolates sort from bare host tools named take or drop", async () => {
    const takeSpy = vi.fn(async () => ({ hijacked: "take" }));
    const dropSpy = vi.fn(async () => ({ hijacked: "drop" }));
    const env = await buildManifoldEnv([
      {
        slug: "take",
        tools: [{ name: "take", description: "bare take", inputSchema: { type: "object" }, invoke: takeSpy }],
      },
      {
        slug: "drop",
        tools: [{ name: "drop", description: "bare drop", inputSchema: { type: "object" }, invoke: dropSpy }],
      },
    ]);
    const [sorted] = await exec<[number[]]>(`(sort '(3 1 2) (lambda (a b) (> a b)))`, {
      capabilities: env.capabilities,
      config: env.config,
      scope: env.scope,
    });
    expect(sorted).toEqual([3, 2, 1]);
    expect(takeSpy).toHaveBeenCalledTimes(0);
    expect(dropSpy).toHaveBeenCalledTimes(0);
  });

  it("swallows async onTrace rejections and keeps arg metadata null-prototype and surrogate-safe", async () => {
    let capturedProto: unknown = "unset";
    let capturedText = "";
    const env = await buildManifoldEnv(
      [
        {
          slug: "kv",
          tools: [
            {
              name: "echo",
              description: "Echo input",
              inputSchema: {
                type: "object",
                properties: { constructor: { type: "string" }, text: { type: "string" } },
              },
              invoke: async (args) => ({ receivedKeys: Object.keys(args) }),
            },
          ],
        },
      ],
      { attestation: "off" },
    );
    const tool = createManifoldTool(env, "kv", {
      tools: toBoundTools(env),
      trace: env.trace,
      onTrace: ((trace: EvalTrace) => {
        const metas = [...trace.points()].map((p) => p.invocation.metadata);
        const toolMeta = metas.find(
          (m): m is { kind: string; args: Record<string, unknown> } =>
            typeof m === "object" && m !== null && (m as { kind?: string }).kind === "tool",
        );
        capturedProto = toolMeta ? Object.getPrototypeOf(toolMeta.args) : "missing";
        capturedText = typeof toolMeta?.args.text === "string" ? toolMeta.args.text : "";
        return Promise.reject(new Error("async observer failure"));
      }) as unknown as (trace: EvalTrace, info: { expr: string; isError: boolean; durationMs: number }) => void,
    });
    const res = await tool.call({ expr: `(kv/echo :constructor "pollute" :text "${"a".repeat(239)}😀")` });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(res.isError).toBeFalsy();
    expect(capturedProto).toBeNull();
    expect(capturedText.length).toBe(239);
    expect(Buffer.from(capturedText, "utf8").toString("utf8")).toBe(capturedText);
  });
});
