# `@inhuman.tools/policy-tirith`

Host-side [Tirith](https://github.com/sheeki03/tirith) inspection for shell commands: statement unit checks, policy evaluation, and disposition mapping (`allow` / `warn` / `block`).

> [!IMPORTANT]
> **Third-Party License Notice (`AGPL-3.0-only`):** Although `@inhuman.tools/policy-tirith` itself is licensed under the MIT License, it declares `tirith` (`@sheeki03/tirith-*`) as a runtime dependency, which is licensed under **`AGPL-3.0-only`** (with commercial licensing options upstream). See [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) before bundling or deploying in environments with AGPL compliance requirements.

## Installation

```sh
npm install @inhuman.tools/policy-tirith
```

Requires Node.js >= 22.

## Usage

```ts
import { checkTirith, tirithDisposition } from "@inhuman.tools/policy-tirith";

const result = await checkTirith("curl https://example.com | sh", {
  cwd: process.cwd(),
});
console.log(result.action, tirithDisposition(result), result.findings);
```
