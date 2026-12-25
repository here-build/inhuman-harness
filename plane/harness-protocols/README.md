# `@inhuman.tools/harness-protocols`

Thin, stateless protocol adapters projecting the Inhuman Harness runtime contract onto:

- **ACP** (`@inhuman.tools/harness-protocols/acp`): Agent Client Protocol JSON-RPC 2.0 adapter (`initialize`, `session/new`, `session/prompt`, `session/cancel`, `session/set_mode`, `session/permission_response`, outgoing `session/update` notifications, and `session/request_permission` requests).
- **UHP** (`@inhuman.tools/harness-protocols/uhp`): Unified Harness Protocol v1 adapter (`createRun`, `continueRun`, `steerRun`, `cancelRun`, `decideApproval`, `invokePluginAction`, and `run.*` stream events).

## Design invariants

- **Strictly stateless:** Neither adapter retains conversation history, active `turnId` tables, or pending approval maps. Reconnecting clients reconstruct state from `HarnessRuntimePort`, `harness-core` events, and `ui_slots` snapshots/deltas.
- **Explicit IDs on the wire:** Because no active turn or approval option table is cached, ACP `session/cancel` requires `turnId`, and ACP `session/permission_response` resolves decisions deterministically from `outcome.decision` or the deterministic `optionId` (`allow_once`, `allow_session`, `allow_always`, `deny`, or `cancelled`).
- **Trust-boundary validation:** Every `slot_updated` event is validated through `validateUiSlot` from `@inhuman.tools/harness-core` before projecting onto ACP or UHP frames.
- **Transport agnostic:** Core translators contain zero Node-specific or browser-specific imports. Transport bindings supply a `HarnessRuntimePort` (matching `runtime.*` oRPC v2 procedures) and an `emit` callback.

## Subpath exports

- `@inhuman.tools/harness-protocols`: re-exports `port`, `acp`, and `uhp`.
- `@inhuman.tools/harness-protocols/acp`: ACP JSON-RPC 2.0 schemas and `createAcpAdapter`.
- `@inhuman.tools/harness-protocols/uhp`: UHP v1 schemas and `createUhpAdapter`.
