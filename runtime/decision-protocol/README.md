# `@inhuman.tools/decision-protocol`

Multi-protocol Decision Model detection and wire adapters (`jev`, `openai-decisions`, `gemini-decisions`, `levanto-sage`, and `chat-completions` fallback).

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/decision-protocol
```

## Entry point

- `@inhuman.tools/decision-protocol` — `DECISION_PROTOCOLS`, `DECISION_FEATURES`, `resolveKnownDecisionCapabilities`, `probeDecisionCapabilities`, `executeDecisionRequest`, `normalizeDecisionAnswer`, `defaultBaseUrlForProtocol`, `defaultModelForProtocol`, `decisionFeaturesFor`, `buildDecisionCapabilities`, `callDecisionsViaChatCompletions`

## Usage

```ts
import { probeDecisionCapabilities, executeDecisionRequest } from "@inhuman.tools/decision-protocol";

const capabilities = await probeDecisionCapabilities({
  baseUrl: "https://api.openai.com/v1",
});

const result = await executeDecisionRequest({
  capabilities,
  baseUrl: "https://api.openai.com/v1",
  apiKey: process.env.OPENAI_API_KEY,
  model: "gpt-6-luna",
  state: "User asked to delete node_modules.",
  questions: {
    safe: { type: "noul", instructions: "Is this action safe to run without confirmation?" },
  },
});
```

## License

[MIT](./LICENSE.md).
