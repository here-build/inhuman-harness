import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, expect, test } from "vitest";

import { foregroundChoices, parseAgentPin } from "#harness/extensions/index.js";

import { applyPackPlugins } from "../../../toolkit/actor.js";
import { KernelToolCatalog } from "../../../toolkit/tool-table.js";
import { pluginBotRecipes, recipePin } from "../plugin-bots.js";

const PLUGINS = fileURLToPath(new URL("../../../../../../../plugins", import.meta.url));

function installed(dir: string) {
  const root = join(PLUGINS, dir);
  const manifest = JSON.parse(readFileSync(join(root, "plugin.json"), "utf8")) as { name: string };
  return { name: manifest.name, root };
}

test("the repository's plugins compile their non-foreground bots into recipes", async () => {
  const promptPack = inlinePlugin("prompt-pack", {
    "plugin.json": JSON.stringify({
      name: "prompt-pack",
      extensions: { "tools.inhuman": { bots: ["./foreground.prompt", "./prompt-scout.prompt"] } },
    }),
    "foreground.prompt": "---\nattach: foreground\n---\nForeground.\n",
    "prompt-scout.prompt":
      "---\ndescription: prompt scout\ntools:\n  - read_file\nbehavior:\n  program: ./prompt-scout.scm\n---\nPrompt scout.\n",
    "prompt-scout.scm": "(define scouted #t)\n",
  });
  const packages = [
    ...["inhuman-plugin-goal", "inhuman-plugin-tasks", "inhuman-plugin-fusion"].map(installed),
    promptPack,
  ];
  const problems = new Map<string, string[]>();
  const bots = pluginBotRecipes(packages, problems);
  const recipes = bots.map((row) => row.recipe);
  const promptScout = recipes.find((recipe) => recipe.spec.name === "prompt-scout");
  const pinned = await recipePin(promptScout?.spec.behavior ?? null, packages);
  const pin = parseAgentPin(pinned.pin);

  const catalog = new KernelToolCatalog();
  const offloadPluginUrl = pathToFileURL(join(PLUGINS, "inhuman-plugin-offload-tingle/dist/plugin.js")).href;
  const offloadModule = (await import(offloadPluginUrl)) as { default?: unknown };
  const applied = await applyPackPlugins(catalog, [
    { pluginName: "offload-tingle", module: offloadModule.default ?? offloadModule },
  ]);
  const offloadRecord = catalog.pluginInstall.plugins.get("offload-tingle");

  expect({
    problems: [...problems],
    owner: bots.find((row) => row.recipe.spec.name === "prompt-scout")?.plugin,
    recipes: Object.fromEntries(recipes.map((recipe) => [recipe.spec.name, recipe.spec.tools])),
    pinned: pin.behaviors.map((row) => ({
      plugin: row.plugin,
      bot: row.bot,
      modules: row.modules.map((module) => module.path),
      revision: row.revision,
    })),
    recorded: pinned.revision,
    offloadErrors: applied.errors,
    offloadCompiled: Object.fromEntries(
      (offloadRecord?.compiledRecipes ?? []).map((recipe) => [recipe.spec.name, recipe.spec.tools]),
    ),
  }).toEqual({
    problems: [],
    owner: "prompt-pack",
    recipes: expect.objectContaining({ "prompt-scout": ["read_file"] }),
    pinned: [
      {
        plugin: "prompt-pack",
        bot: "prompt-scout",
        modules: [expect.stringMatching(/prompt-scout\.scm$/)],
        revision: pinned.revision,
      },
    ],
    recorded: pinned.revision,
    offloadErrors: [],
    offloadCompiled: { writer: [], scout: [] },
  });
  expect(Object.keys(Object.fromEntries(recipes.map((recipe) => [recipe.spec.name, 1])))).not.toContain("foreground");
});

function inlinePlugin(name: string, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "plugin-bots-"));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  return { name, root };
}

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("bots attach to the foreground by frontmatter and declare their scope", () => {
  const bots = (files: string[]) => ({
    "plugin.json": JSON.stringify({
      name: "scoped",
      extensions: { "tools.inhuman": { bots: files } },
    }),
  });
  const plugin = inlinePlugin("scoped", {
    ...bots(["./foreground.prompt", "./keeper.prompt", "./helper.prompt"]),
    "foreground.prompt": "---\ndescription: not attached\n---\nA named bot.\n",
    "keeper.prompt": "---\nattach: foreground\nbehavior:\n  program: ./keeper.scm\n---\nForeground.\n",
    "keeper.scm": "(define kept 1)\n",
    "helper.prompt": "---\nscope: project\n---\nProject helper.\n",
  });
  const broken = inlinePlugin("broken", {
    ...bots(["./wide.prompt"]),
    "wide.prompt": "---\nscope: galaxy\n---\nNo.\n",
  });
  const jsenv = inlinePlugin("jsenv", {
    ...bots(["./env.prompt"]),
    "env.prompt": "---\nbehavior:\n  program: ./env.scm\n  environment: ./env.ts\n---\nNo.\n",
    "env.scm": "(define x 1)\n",
    "env.ts": "export {};\n",
  });
  const problems = new Map<string, string[]>();
  const recipes = pluginBotRecipes([plugin, broken, jsenv], problems).map((row) => row.recipe.spec);
  const errors: string[] = [];

  expect({
    recipes: Object.fromEntries(recipes.map((spec) => [spec.name, spec.recipeScope])),
    problems: [...problems],
    foreground: foregroundChoices([plugin], errors).map((row) => row.bot.name),
    optedOut: foregroundChoices([{ ...plugin, foreground: false }], errors),
    errors,
  }).toEqual({
    recipes: { foreground: "session", helper: "project" },
    problems: [
      ["broken", [expect.stringContaining("recipe scope must be session, project, or global")]],
      ["jsenv", [expect.stringContaining("bot env: behavior environment modules run JS in the host")]],
    ],
    foreground: ["keeper"],
    optedOut: [],
    errors: [],
  });
});

test("a recipe behavior that does not name an installed plugin bot does not pin", async () => {
  await expect(recipePin({ program: "./x.scm" }, [])).rejects.toThrow(
    "bot behavior must come from an installed plugin's .prompt bot",
  );
  await expect(recipePin({ plugin: "gone", bot: "writer" }, [])).rejects.toThrow(
    "plugin gone is not installed and enabled",
  );
});
