# `@inhuman.tools/activity`

Session activity metadata normalization (`update_metadata`: title, description, and single-round semantics). Pure TypeScript.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/activity
```

## Usage

```ts
import { normalizeMetadata } from "@inhuman.tools/activity";

const meta = normalizeMetadata({
  current_turn_title: "  Refactor auth flow  ",
  current_turn_description: "Updating token refresh logic",
});
```

## License

[MIT](./LICENSE.md).
