# `@inhuman.tools/tool-call-normalize`

Normalizes model-native tool-call dialects (Hermes, LongCat, Qwen XML, OpenAI-native, and related formats) for both streamed deltas and completed messages into OpenAI-style `tool_calls` plus clean prose and reasoning channels.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/tool-call-normalize
```

## Entry point

- `@inhuman.tools/tool-call-normalize` — `createStreamNormalizer`, `normalizeMessage`, `NormalizeError`

## License

[MIT](./LICENSE.md).
