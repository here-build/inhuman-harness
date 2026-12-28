# `@inhuman.tools/rpc`

Transport-independent HTTP oRPC v2 primitives, error taxonomy, shared Zod domain schemas, typed `flow` engine, OpenAPI HTTP handler, and client factory.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/rpc
```

## Entry points

- `@inhuman.tools/rpc` — error taxonomy, metadata helpers, `flowContract`, core helpers
- `@inhuman.tools/rpc/schemas` — shared Zod domain schemas and `REASONING_EFFORTS`
- `@inhuman.tools/rpc/flow` — `FlowStep`, `FlowAnswer`, `FlowResult` types and schemas
- `@inhuman.tools/rpc/server` — `authorizeProcedure`, `planeAuthMiddleware`, `FlowStore`, `createFlowRouter`, `createHarnessRpcHandler`
- `@inhuman.tools/rpc/client` — `createRpcClient`
- `@inhuman.tools/rpc/node` — `createUnixSocketFetch`
- `@inhuman.tools/rpc/openapi` — `generateOpenApiSpec`
- `@inhuman.tools/rpc/meta` — `HarnessMeta`, `listProcedures`

## License

[MIT](./LICENSE.md).
