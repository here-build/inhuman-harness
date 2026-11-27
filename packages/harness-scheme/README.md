# `@inhuman.tools/harness-scheme`

Scheme runtime faces for a harness session: catalog descriptions (`schemeReplDescription`), reserved keyword lists (`./keywords`), provenance replay (`./replay`), and `scheme_repl` interpreter host.

Requires **Node.js 22+**. `./keywords` and `./replay` are browser-safe; the root entry uses `node:fs` via `scheme-program/fs`.

## Install

```sh
npm install @inhuman.tools/harness-scheme
```

## Entry points

- `@inhuman.tools/harness-scheme` — daemon/Node host integration
- `@inhuman.tools/harness-scheme/keywords` — browser-safe Scheme keyword table
- `@inhuman.tools/harness-scheme/replay` — browser-safe provenance replay

## License

[MIT](./LICENSE.md).
