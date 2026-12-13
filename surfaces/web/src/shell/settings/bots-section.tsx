import { useState } from "react";
import { ConfirmDeleteButton, Switch } from "@inhuman.tools/harness-ui";
import { DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { useDial } from "../../client/context.js";
import {
  mcpDrafts,
  mcpHint,
  mcpOption,
  mcpPayload,
  mcpPoolCaption,
  mcpServerLine,
  mcpServerOptions,
  serverChoices,
  type McpGrantDraft,
  type McpServerOption,
} from "../bot-mcp.js";
import {
  asText,
  botsOf,
  connectionsOf,
  Empty,
  Group,
  isDaemonReady,
  Notice,
  openProject,
  runControl,
  shownName,
  splitList,
  type BotFace,
} from "./shared.js";
import { resolveProjectId, skillsFromScm } from "../project-skills.js";

const COMMON_TOOLS = ["read_file", "write_file", "edit_file", "grep", "glob", "list_dir", "shell"] as const;

function toggleCsvToken(raw: string, token: string): string {
  const list = splitList(raw);
  const exists = list.includes(token);
  const next = exists ? list.filter((item) => item !== token) : [...list, token];
  return next.join(", ");
}

/** Home and project custom bots editor and list view. */
export const Bots = observer(function BotsView() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const project = openProject(dial);
  const availableSkills = skillsFromScm(dial, project).map((skill) => skill.name);
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState<BotDraft | null>(null);
  const edit = (draft: BotDraft | null) => {
    setSaved(false);
    setEditing(draft);
  };
  const home = Object.entries(botsOf(dial.kernel?.root)).map(([name, bot]) => ({ name, bot, scope: "home" as const }));
  const projectBots =
    project == null
      ? []
      : Object.entries(botsOf(dial.projects.get(project)?.root ?? dial.project?.root)).map(([name, bot]) => ({
          name,
          bot,
          scope: "project" as const,
        }));
  const save = (draft: BotDraft) => {
    setSaved(false);
    setNotice("");
    const name = draft.name.trim();
    const spec = {
      name,
      description: draft.description,
      instructions: draft.instructions,
      recipeScope: draft.recipeScope,
      tools: splitList(draft.tools),
      skills: splitList(draft.skills),
      keepAlive: draft.keepAlive,
      mcp: mcpPayload(draft.mcp).map((grant) => ({
        server: grant.server,
        ...(grant.tools === undefined ? {} : { tools: [...grant.tools] }),
        ...(grant.account === undefined ? {} : { account: grant.account }),
        ...(grant.session === undefined ? {} : { session: grant.session }),
      })),
    };
    void runControl(ready, () => {
      if (draft.scope === "project" && project != null) {
        const projectId = resolveProjectId(dial, project) ?? project;
        return dial.control.projects.bots.upsert({ projectId, ...spec });
      }
      return dial.control.bots.upsert(spec);
    }).then((error) => {
      setNotice(error);
      const ok = error === "";
      setSaved(ok);
      if (ok) setEditing(null);
      return undefined;
    });
  };
  return (
    <>
      <Notice message={notice} />
      <BotGroup
        title="Home bots"
        intro="Reusable subagent recipes stored in your home folder and available in every project."
        rows={home}
        disabled={!ready}
        onEdit={(name, bot) => edit(draftFrom(name, bot, "home"))}
        onRemove={(name) => {
          setSaved(false);
          return runControl(ready, () => dial.control.bots.delete({ name })).then((err) => {
            setNotice(err);
            return err;
          });
        }}
      />
      <BotGroup
        title="Project bots"
        intro={
          project == null
            ? "Open a project to define project-specific bots or override home bots."
            : "Recipes stored in this project override home bots with the same name."
        }
        rows={projectBots}
        disabled={!ready}
        onEdit={(name, bot) => edit(draftFrom(name, bot, "project"))}
        onRemove={(name) => {
          if (project == null) return Promise.resolve("");
          setSaved(false);
          const projectId = resolveProjectId(dial, project) ?? project;
          return runControl(ready, () => dial.control.projects.bots.delete({ projectId, name })).then((err) => {
            setNotice(err);
            return err;
          });
        }}
      />
      {editing == null ? (
        <div className="settings-actions">
          <Button
            variant="secondary"
            disabled={!ready}
            onClick={() =>
              edit({
                scope: project == null ? "home" : "project",
                name: "",
                description: "",
                instructions: "",
                recipeScope: "session",
                tools: "",
                skills: "",
                keepAlive: false,
                mcp: [],
                fresh: true,
              })
            }
          >
            New bot
          </Button>
        </div>
      ) : (
        <BotForm
          draft={editing}
          project={project}
          availableSkills={availableSkills}
          servers={mcpServerOptions(connectionsOf(dial), editing.recipeScope, project ?? "")}
          onChange={edit}
          onCancel={() => edit(null)}
          onSave={() => save(editing)}
        />
      )}
      {saved ? (
        <p className="text-sm text-ink" role="status">
          Bot saved.
        </p>
      ) : null}
    </>
  );
});

function BotGroup({
  title,
  intro,
  rows,
  disabled,
  onEdit,
  onRemove,
}: {
  readonly title: string;
  readonly intro: string;
  readonly rows: readonly { readonly name: string; readonly bot: BotFace }[];
  readonly disabled: boolean;
  readonly onEdit: (name: string, bot: BotFace) => void;
  readonly onRemove: (name: string) => Promise<string>;
}) {
  return (
    <Group title={title} intro={intro}>
      {rows.length === 0 ? <Empty>None configured.</Empty> : null}
      {rows.map(({ name, bot }) => {
        const display = shownName(bot.name, name);
        return (
          <article key={name} className="settings-row">
            <div className="settings-row-main">
              <div className="settings-grow">
                <p className="truncate text-sm font-strong">{display}</p>
                <p className="truncate text-sm text-muted">
                  {shownName(bot.error ?? bot.description ?? bot.recipeScope, "")}
                </p>
                {mcpServerLine(bot.mcpJson) === "" ? null : (
                  <p className="truncate text-xs text-subtle">MCP: {mcpServerLine(bot.mcpJson)}</p>
                )}
              </div>
              <div className="settings-actions">
                <Button
                  variant="ghost"
                  disabled={disabled}
                  aria-label={`Edit ${display}`}
                  onClick={() => onEdit(name, bot)}
                >
                  Edit
                </Button>
                <ConfirmDeleteButton
                  label="Remove"
                  ariaLabel={`Remove ${display}`}
                  confirmLabel="Confirm"
                  confirmAriaLabel={`Confirm removing ${display}`}
                  disabled={disabled}
                  onConfirm={() => onRemove(name)}
                />
              </div>
            </div>
          </article>
        );
      })}
    </Group>
  );
}

type BotDraft = {
  readonly scope: "home" | "project";
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly recipeScope: "session" | "project" | "global";
  readonly tools: string;
  readonly skills: string;
  readonly keepAlive: boolean;
  readonly mcp: readonly McpGrantDraft[];
  readonly fresh: boolean;
};

function draftFrom(name: string, bot: BotFace, scope: "home" | "project"): BotDraft {
  const recipe = bot.recipeScope === "project" || bot.recipeScope === "global" ? bot.recipeScope : "session";
  return {
    scope,
    name: shownName(bot.name, name),
    description: asText(bot.description),
    instructions: asText(bot.instructions),
    recipeScope: recipe,
    tools: (bot.tools ?? []).join(", "),
    skills: (bot.skills ?? []).join(", "),
    keepAlive: bot.keepAlive === true,
    mcp: mcpDrafts(bot.mcpJson),
    fresh: false,
  };
}

function BotForm({
  draft,
  project,
  availableSkills,
  servers,
  onChange,
  onCancel,
  onSave,
}: {
  readonly draft: BotDraft;
  readonly project: string | null;
  readonly availableSkills: readonly string[];
  readonly servers: readonly McpServerOption[];
  readonly onChange: (draft: BotDraft) => void;
  readonly onCancel: () => void;
  readonly onSave: () => void;
}) {
  const selectedTools = new Set(splitList(draft.tools));
  const selectedSkills = new Set(splitList(draft.skills));
  return (
    <Group
      title={draft.fresh ? "New bot" : `Edit ${draft.name}`}
      intro="Configure the bot's prompt, instance sharing scope, allowed tools, skills, and MCP server access."
    >
      <div className="settings-grid">
        <DropdownSelect
          label="Stored in"
          className="col-span-full"
          value={draft.scope}
          isDisabled={!draft.fresh}
          onChange={(value) => onChange({ ...draft, scope: value === "home" ? "home" : "project" })}
          options={[
            { id: "home", label: "Home" },
            { id: "project", label: "This project", isDisabled: project == null },
          ]}
        />
        <TextField
          label="Name"
          className="col-span-full"
          value={draft.name}
          isDisabled={!draft.fresh}
          spellCheck={false}
          placeholder="scribe"
          onChange={(value) => onChange({ ...draft, name: value })}
        />
        <TextField
          label="Description"
          className="col-span-full"
          value={draft.description}
          placeholder="Short summary shown to parent agents"
          onChange={(value) => onChange({ ...draft, description: value })}
        />
        <TextField
          label="Instructions"
          className="col-span-full"
          multiline
          rows={6}
          value={draft.instructions}
          placeholder="System prompt guiding how this bot works…"
          onChange={(value) => onChange({ ...draft, instructions: value })}
        />
        <DropdownSelect
          label="Instance scope"
          className="col-span-full"
          value={draft.recipeScope}
          onChange={(value) =>
            onChange({ ...draft, recipeScope: value === "project" || value === "global" ? value : "session" })
          }
          options={[
            { id: "session", label: "Session — isolated per conversation (uses project-pinned MCP)" },
            { id: "project", label: "Project — shared across this project (uses project-pinned MCP)" },
            { id: "global", label: "Global — shared across all projects (uses unpinned global MCP)" },
          ]}
        />
        <div className="col-span-full flex flex-col gap-1.5">
          <TextField
            label="Tools"
            value={draft.tools}
            inputClassName="mono"
            spellCheck={false}
            placeholder="read_file, grep, shell"
            onChange={(value) => onChange({ ...draft, tools: value })}
          />
          <div className="settings-actions">
            {COMMON_TOOLS.map((tool) => (
              <Button
                key={tool}
                variant={selectedTools.has(tool) ? "secondary" : "ghost"}
                className="permission-chip mono"
                onClick={() => onChange({ ...draft, tools: toggleCsvToken(draft.tools, tool) })}
              >
                {tool}
              </Button>
            ))}
          </div>
        </div>
        <div className="col-span-full flex flex-col gap-1.5">
          <TextField
            label="Skills"
            value={draft.skills}
            inputClassName="mono"
            spellCheck={false}
            placeholder="Comma-separated skill names"
            onChange={(value) => onChange({ ...draft, skills: value })}
          />
          {availableSkills.length > 0 ? (
            <div className="settings-actions">
              {availableSkills.map((skill) => (
                <Button
                  key={skill}
                  variant={selectedSkills.has(skill) ? "secondary" : "ghost"}
                  className="permission-chip mono"
                  onClick={() => onChange({ ...draft, skills: toggleCsvToken(draft.skills, skill) })}
                >
                  {skill}
                </Button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="col-span-full">
          <Switch isSelected={draft.keepAlive} onChange={(keepAlive) => onChange({ ...draft, keepAlive })}>
            <span className="text-sm">Keep alive between calls</span>
          </Switch>
        </div>
        <McpGrants draft={draft} project={project} servers={servers} onChange={onChange} />
        <div className="settings-actions col-span-full">
          <Button variant="default" disabled={draft.name.trim() === ""} onClick={onSave}>
            Save bot
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    </Group>
  );
}

function McpGrants({
  draft,
  project,
  servers,
  onChange,
}: {
  readonly draft: BotDraft;
  readonly project: string | null;
  readonly servers: readonly McpServerOption[];
  readonly onChange: (draft: BotDraft) => void;
}) {
  const replace = (index: number, grant: McpGrantDraft) => {
    onChange({ ...draft, mcp: draft.mcp.map((row, at) => (at === index ? grant : row)) });
  };
  const caption =
    servers.length === 0 && draft.recipeScope !== "global" && (project ?? "") !== ""
      ? "No MCP servers are pinned to this project yet. Pin a server in the MCP tab or switch Instance scope to Global."
      : mcpPoolCaption(draft.recipeScope, project ?? "");
  return (
    <div className="settings-mcp">
      <p className="text-xs text-muted">{caption}</p>
      {draft.mcp.map((grant, index) => {
        const option = mcpOption(servers, grant.server);
        const choices = serverChoices(servers, grant.server);
        return (
          <fieldset key={`${grant.server}:${index}`} className="settings-row m-0">
            <legend className="text-xs font-strong px-1">{grant.server === "" ? "MCP grant" : grant.server}</legend>
            <DropdownSelect
              label="Server"
              value={grant.server}
              onChange={(value) => replace(index, { ...grant, server: String(value ?? "") })}
              options={choices.map((choice) => ({ id: choice.server, label: choice.server }))}
            />
            <TextField
              label="Server tools"
              className="col-span-full"
              value={grant.tools}
              inputClassName="mono"
              spellCheck={false}
              placeholder={mcpHint(option, "tools")}
              onChange={(value) => replace(index, { ...grant, tools: value })}
            />
            <TextField
              label="Account binding (optional)"
              className="col-span-full"
              value={grant.account}
              spellCheck={false}
              placeholder={mcpHint(option, "account")}
              onChange={(value) => replace(index, { ...grant, account: value })}
            />
            <TextField
              label="Session binding (optional)"
              className="col-span-full"
              value={grant.session}
              spellCheck={false}
              placeholder={mcpHint(option, "session")}
              onChange={(value) => replace(index, { ...grant, session: value })}
            />
            <div className="settings-actions">
              <Button
                variant="ghost"
                onClick={() => onChange({ ...draft, mcp: draft.mcp.filter((_, at) => at !== index) })}
              >
                Remove server
              </Button>
            </div>
          </fieldset>
        );
      })}
      <div className="settings-actions">
        <Button
          variant="secondary"
          disabled={servers.length === 0}
          onClick={() => {
            if (servers.length === 0) return;
            const first = servers[0];
            onChange({
              ...draft,
              mcp: [...draft.mcp, { server: first.server, tools: "", account: "", session: "" }],
            });
          }}
        >
          Add server
        </Button>
      </div>
    </div>
  );
}
