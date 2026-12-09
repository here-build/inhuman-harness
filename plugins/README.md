# Exemplar packs

`inhuman-plugin-documents` (`@inhuman.tools/plugin-documents`) is an
embedding SDK pack for reading and visually inspecting attached session
documents (PDF, DOCX, DOC, ODT, XLSX, XLS, XLSB, ODS, ZIP, RTF, CSV, TXT)
via `SessionFilesPort`, optional `DocumentOcrPort`, and native MCP image blocks.
See its [integration guide](inhuman-plugin-documents/README.md).

Publishable runtime bundles installed with CLI contours live alongside it:
- `inhuman-plugin-machine-runtime` (`@inhuman.tools/plugin-machine-runtime`) — client-only local FS/shell tools, coding bots, file finder pool, and local workspace hooks.
- `inhuman-plugin-system-bots` (`@inhuman.tools/plugin-system-bots`) — runtime-independent system bots (`web-research`).

## Integrations

| Dir | Package | Integration |
|-----|---------|-------------|
| `inhuman-plugin-cua` | `@inhuman.tools/plugin-cua` | Official local `cua-driver mcp`: desktop screenshots, accessibility and GUI input. Requires a separately installed Cua Driver and OS permissions. See its README. |

Public stdio MCP declarations currently support kernel-global processes only (omitted scope also means global). Explicit `session` or `workspace` public transports are rejected with a plugin problem instead of silently sharing state across projects. Private MCP declarations keep their separate scoped binding path.

These packs are behavior programs. A bot's `.prompt` selects `behavior.program`. Scoped state is a Scheme reducer and its methods. Installation does not register one program for every agent.

Host builtins that still construct `InhumanPlugin` live on the daemon (`packages/harness/src/server/system-plugins`). The notebook catalog (`task__*`) is one of those builtins: it imports `@inhuman.tools/plugin-tasks` into `SYSTEM_ENTRIES`. That module is the trajectory projection, not the pack's `plugin.json` load path.

| Dir | Package | Behavior |
|-----|---------|----------|
| `inhuman-plugin-tasks` | `@inhuman.tools/plugin-tasks` | Session pages (`create` / `start` / `drop` / `after`, host-sealed exam) |
| `inhuman-plugin-offload-tingle` | `@inhuman.tools/plugin-offload-tingle` | Programmatic `InhumanPlugin` (`offload` / `tingle`), private SQLite FTS5 MCP or pluggable backend |
| `inhuman-plugin-goal` (`goal`) | `@inhuman.tools/plugin-goal` | Session goal. `/goal <objective>` sets it through `plugin/method`. The foreground `hook/round` continues or blocks |
| `inhuman-plugin-fusion` | `@inhuman.tools/plugin-fusion` | Session planner. One round-end note fuses the plan with a granted memory read |
