# Inhuman Harness

Inhuman Harness is a web workspace and reusable React UI architecture for engineers orchestrating autonomous coding sessions, reviewing file diffs and command output, managing provider connections, and auditing live tool execution.

## Audience & Usage Context

- **Primary operators:** Software engineers running long or parallel coding turns across projects on desktop monitors, laptops, tablets, and mobile browsers.
- **Secondary integrators:** Product and platform teams embedding harness sessions, transcripts, or composer workflows inside external hosts via `@inhuman.tools/harness-ui` and `@inhuman.tools/harness-transcript`.
- **Workspace posture:** Calm, high-density precision. System chrome recedes into neutral paper planes so code, diffs, reasoning traces, approval gates, and direct user commands occupy the foreground.

## Core Workflows

- **Session & project navigation:** Switch active workspaces along a bottom or top project strip, manage multi-machine sessions in the rail sidebar, and swipe or open row actions without losing active transcript context.
- **Streaming transcript & artifact inspection:** Inspect structured agent rounds, collapsed reasoning trails, shell terminal output with ANSI fidelity, workflow graphs, and side-by-side or overlay file/diff previews.
- **Drafting, model selection & approvals:** Compose prompts with keyboard- and touch-accessible image attachments, slash skill completion, reasoning-effort selection, multi-provider model search/drill-down, and guarded two-step or throttled execution approval doors.
- **Configuration & appearance:** Configure provider connections, web tools, MCP servers, plugins, skills, bots, permissions, runtime limits, and persistent light/dark/system color-scheme preference inside `SettingsModal`.

## Brand & Copy Posture

- **Voice:** Concise, operational English (`VoiceProvider` / `VoiceCatalog`) free of exclamation marks, conversational filler, or anthropomorphized chat bubbles.
- **White-label layering:** Visual identity (**Graphic Precision** by default) lives in tokenized CSS layers (`tokens`, `axes`, `primitives`, `compositions`, `blocks`), keeping interaction logic separable from host styling overrides.
