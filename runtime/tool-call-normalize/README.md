# `@inhuman.tools/tool-call-normalize`

Normalizes model-native tool-call dialects (Hermes, LongCat, Qwen XML, OpenAI-native, and related formats) for both streamed deltas and completed messages into OpenAI-style `tool_calls` plus clean prose and reasoning channels.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/tool-call-normalize
```

## Entry point

- `@inhuman.tools/tool-call-normalize` — `createStreamSession`, `normalizeMessage`, `NormalizeError`

## Usage

```ts
import { normalizeMessage } from "@inhuman.tools/tool-call-normalize";

const normalized = normalizeMessage({
  role: "assistant",
  content: '<think>reasoning</think>Done.<tool_call>{"name":"read","arguments":{"path":"README.md"}}</tool_call>',
});
// normalized.content === "Done."
// normalized.reasoning_content === "reasoning"
// normalized.tool_calls === [{ id, type: "function", function: { name: "read", arguments: "{\"path\":\"README.md\"}" } }]
```

## License

[MIT](./LICENSE.md).
