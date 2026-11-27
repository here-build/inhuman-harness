# `@inhuman.tools/rpc-core`

Transport-independent HTTP oRPC v2 primitives, error taxonomy, shared Zod domain schemas, typed `flow` engine, OpenAPI HTTP handler, and client factory.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/rpc-core
```

## Entry points

- `@inhuman.tools/rpc-core` — error taxonomy, metadata helpers, `flowContract`, core helpers
- `@inhuman.tools/rpc-core/schemas` — shared Zod domain schemas and `REASONING_EFFORTS`
- `@inhuman.tools/rpc-core/flow` — `FlowStep`, `FlowAnswer`, `FlowResult` types and schemas
- `@inhuman.tools/rpc-core/server` — `authorizeProcedure`, `planeAuthMiddleware`, `FlowStore`, `createFlowRouter`, `createHarnessRpcHandler`
- `@inhuman.tools/rpc-core/client` — `createRpcClient`
- `@inhuman.tools/rpc-core/node` — `createUnixSocketFetch`
- `@inhuman.tools/rpc-core/openapi` — `generateOpenApiSpec`
- `@inhuman.tools/rpc-core/meta` — `HarnessMeta`, `listProcedures`

## License

[MIT](./LICENSE.md).
