# `@inhuman.tools/harness-model`

Reactive MobX document models (`KernelRoot`, `ProjectRoot`, `SessionRoot`, `SessionDocument`), tape jobs/turns, and shared model schemas. No client transport.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/harness-model
```

## Entry points

- `@inhuman.tools/harness-model` — shared tape/job models and helpers
- `@inhuman.tools/harness-model/kernel` — `KernelRoot`, `ProjectRoot`, `ProjectDocument`, `InstalledPlugin`, `BotSpec`
- `@inhuman.tools/harness-model/session` — `SessionDocument`, `SessionRoot`, `SessionTurn`, `ProgrammaticJob`
- `@inhuman.tools/harness-model/register`, `./session/register`, `./json-record`, `./vt-text`, `./schemas`, `./shared`

## License

[MIT](./LICENSE.md).
