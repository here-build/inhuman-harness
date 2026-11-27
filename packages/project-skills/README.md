# `@inhuman.tools/project-skills`

Discovers project and user skill drawers (`SKILL.md`), qualifies conflicting invocations, and expands `/skill` prompts (`discoverProjectSkills`, `expandSkillPrompt`, `qualifySkills`, `splitFrontmatter`).

Project discovery walks from `projectPath` to the git root scanning `.inhuman/skills`, `.agents/skills`, `.claude/skills`, `.cursor/skills`, `.codex/skills`, `.github/skills`, `.gemini/skills`, `.grok/skills`, `.opencode/skills`, and `.pi/skills`.

Requires **Node.js 22+**.

## Install

```sh
npm install @inhuman.tools/project-skills
```

## Usage

```ts
import { discoverProjectSkills, expandSkillPrompt } from "@inhuman.tools/project-skills";

const skills = discoverProjectSkills(process.cwd());
const expanded = expandSkillPrompt("/my-skill arg1", skills, new Set());
```

## License

[MIT](./LICENSE.md).
