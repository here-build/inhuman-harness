# `@inhuman.tools/scope-plane-electric`

This optional adapter binds `@electric-sql/client` `Shape`/`ShapeStream` subscriptions
to `@inhuman.tools/scope-plane` (`ElectricShapeSource` and `subscribeElectricLiveShape`)
over the canonical 14-table Agent DB schema:

- `ElectricShapeSource`: compiles lane subscriptions (`kernel_meta`, `active_sessions`
  dual-stream `sessions` + `pending_approvals` union, `recent_sessions` ordered top-N,
  `child_sessions`, `projects`, `connections`, `scope_nodes`, `session_nodes`, `pending_approvals`, `grants`, `scm_resources`, `ui_slots`) and streams
  `shape/delta` frames with `must-refetch` buffering.
- `subscribeElectricLiveShape`: drives a MobX `LiveShape` directly from an
  `@electric-sql/client` `Shape` (e.g. `session_nodes` or `scope_nodes`).

## Install

```sh
npm install @inhuman.tools/scope-plane-electric @electric-sql/client
```

## License

[MIT](./LICENSE.md).
