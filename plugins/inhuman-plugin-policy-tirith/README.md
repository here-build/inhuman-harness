# `@inhuman.tools/plugin-policy-tirith`

Optional **tighten-only** shell policy enrichment plugin for Inhuman Harness.

It delegates additional shell-command inspection to an externally installed `tirith` binary via `enrichPolicy`. Results can only tighten policy decisions (`ask`, `soft-deny`, or `block`) — this plugin can never loosen or override a policy decision to `allow`.

## Installation

```bash
inhuman install @inhuman.tools/plugin-policy-tirith
```

## External `tirith` Binary Lookup

When inspecting a shell/exec tool call, the plugin resolves the executable in this order:

1. Explicit `bin` option passed to `createTirithPolicyPlugin({ bin })`
2. `TIRITH_BIN` environment variable
3. `tirith` on `PATH`

If no `tirith` binary is installed on the host, the plugin gracefully returns `{}` (no-op) so the built-in MIT-licensed WASM `harness-policy` engine continues to enforce the 31-rule floor.

## Licensing Notice (AGPL-3.0)

- `@inhuman.tools/plugin-policy-tirith` itself is licensed under **MIT** and declares **zero** `tirith` or `@sheeki03/tirith-*` package dependencies.
- The external `tirith` CLI binary is a separate third-party program licensed under **AGPL-3.0**. Users who choose to install and run `tirith` alongside this plugin are responsible for complying with the AGPL-3.0 license terms for that binary.
