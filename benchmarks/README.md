# Harness Performance Benchmarks

Benchmark suite for client and multi-tenant server installations of `inhuman-harness-public`, covering storage flush throughput, LiveShape fanout, remote session hydration, client heap footprint, and multi-kernel server density.

## Running

Build workspace dependencies first (`pnpm build`), then run with `--expose-gc` so V8 heap measurements exclude uncollected garbage:

```sh
node --expose-gc benchmarks/run.mjs
```

Results are written to [`baselines/latest.json`](baselines/latest.json).
