# `@inhuman.tools/rpc-local`

Local-machine oRPC v2 plane: daemon shutdown, native OS directory picker, local npm plugin install/remove, and remote relay device auth. Refused on `"server"` contours and over remote connections.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/rpc-local
```

## Entry points

- `@inhuman.tools/rpc-local` / `@inhuman.tools/rpc-local/contract` — `localContract`, `LocalContract`
- `@inhuman.tools/rpc-local/server` — `createLocalRouter`, `LocalRpcPort`, `installLocalPlugin`, `removeLocalPluginFiles`, `NativeDirectoryPicker`

## License

[MIT](./LICENSE.md).
