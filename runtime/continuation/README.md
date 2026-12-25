# `@inhuman.tools/continuation`

Text-only continuation classifier: determines whether an assistant completion promised follow-up work, asked the user a question, or finished. Pure TypeScript.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/continuation
```

## Judge integration

The harness selects `decisionConnection` before `judgeConnection`. Configure the matching model on the kernel or session. The trigger defaults to enabled. An explicit `reActLoopIntentDetectedTrigger.models["connection:model"]` setting overrides the global `enabled` flag for the **speaking model**.

For rounds with `round.purpose === "intent-trigger"`, the harness uses a connection's native `decide()` when available. It sends the visible assistant speech in `state` and the exported `INTENT_TRIGGER_QUESTIONS` in `questions`. A driver can report a smaller input budget via `decisionStateMaxChars(model, questions)`. The default speech limit is 4,000 UTF-16 code units, retaining the beginning and end.

Return the selected label and confidence in `answers["intent-trigger"]` as an SDK choice answer. A confidence above 0.5 admits `continue` or `ask`. An explicit `abstain`, a lower confidence (including 0.5), or `done` settles the turn. An unknown label or malformed score is an invalid assessment.

Chat drivers receive the existing boolean JSON schema. Hosts that adapt a classifier inside `complete()` can match the round purpose, send the same questions, and use `intentChoiceVote(choice, confidence)` to build the schema-compatible response.

## License

[MIT](./LICENSE.md).
