import { useEffect, useState } from "react";
import { ConfirmDeleteButton } from "@inhuman.tools/harness-ui";
import { DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { Empty, Group, isDaemonReady, Notice, openProject, runControl } from "./shared.js";
import { useDial } from "../../client/context.js";
import { resolveProjectId, skillsFromScm } from "../project-skills.js";

/** Home and project skills editor and list view backed by Electric `scm_resources` and HTTP control RPC. */
export const Skills = observer(function SkillsView() {
  const dial = useDial();
  const ready = isDaemonReady(dial);
  const project = openProject(dial);
  const rows = skillsFromScm(dial, project);
  const [notice, setNotice] = useState("");
  const [saved, setSaved] = useState(false);
  const [editingOrigin, setEditingOrigin] = useState<string | null>(null);
  const [draft, setDraft] = useState({
    scope: (project == null ? "home" : "project") as "project" | "home",
    name: "",
    description: "",
    body: "",
  });

  useEffect(() => {
    if (project == null) {
      setDraft((prev) => (prev.scope === "project" ? { ...prev, scope: "home" } : prev));
    }
  }, [project]);

  const resetForm = (scope: "project" | "home") => {
    setEditingOrigin(null);
    setDraft({ scope, name: "", description: "", body: "" });
  };

  const save = () => {
    const effectiveScope = project == null ? "home" : draft.scope;
    const name = draft.name.trim();
    setSaved(false);
    setNotice("");
    void runControl(ready, () => {
      if (effectiveScope === "project" && project != null) {
        const projectId = resolveProjectId(dial, project) ?? project;
        return dial.control.projects.skills.upsert({
          projectId,
          name,
          description: draft.description,
          body: draft.body,
        });
      }
      return dial.control.skills.upsert({ name, description: draft.description, body: draft.body });
    }).then((error) => {
      setNotice(error);
      setSaved(error === "");
      if (error === "") {
        resetForm(effectiveScope);
      }
      return undefined;
    });
  };

  return (
    <>
      <Notice message={notice} />
      <Group
        title="Available skills"
        intro={
          project == null
            ? "Skills are reusable instructions invoked with /name in the composer. Open a project to view and edit project-specific skills."
            : "Skills are reusable instructions invoked with /name in the composer. Changes apply to new turns."
        }
      >
        <div className="settings-list">
          {rows.length === 0 ? <Empty>No skills configured yet.</Empty> : null}
          {rows.map((skill) => (
            <article key={skill.location} className="settings-row">
              <div className="settings-row-main">
                <div className="settings-grow">
                  <p className="truncate text-sm font-strong">
                    {skill.invoke === skill.name ? skill.name : `${skill.name} · /${skill.invoke}`}
                  </p>
                  {skill.description !== "" ? <p className="text-sm text-muted">{skill.description}</p> : null}
                  <p className="truncate text-xs text-subtle">
                    {skill.scope === "home" ? "Home" : "This project"} · <span className="mono">/{skill.invoke}</span>
                  </p>
                </div>
                <div className="settings-actions">
                  <Button
                    variant="ghost"
                    disabled={!ready}
                    aria-label={`Edit ${skill.name}`}
                    onClick={() => {
                      setSaved(false);
                      setNotice("");
                      setEditingOrigin(skill.location);
                      setDraft({
                        scope: skill.scope,
                        name: skill.name,
                        description: skill.description,
                        body: skill.body,
                      });
                    }}
                  >
                    Edit
                  </Button>
                  <ConfirmDeleteButton
                    label="Remove"
                    ariaLabel={`Remove ${skill.name}`}
                    confirmLabel="Confirm"
                    confirmAriaLabel={`Confirm removing ${skill.name}`}
                    disabled={!ready}
                    onConfirm={() => {
                      setSaved(false);
                      setNotice("");
                      return runControl(ready, () => {
                        if (skill.scope === "project" && project != null) {
                          const projectId = resolveProjectId(dial, project) ?? project;
                          return dial.control.projects.skills.delete({ projectId, name: skill.name });
                        }
                        return dial.control.skills.delete({ name: skill.name });
                      }).then((error) => {
                        setNotice(error);
                        if (error === "" && editingOrigin === skill.location) {
                          resetForm(project == null ? "home" : "project");
                        }
                        return error;
                      });
                    }}
                  />
                </div>
              </div>
            </article>
          ))}
        </div>
      </Group>

      <Group
        title={editingOrigin == null ? "New skill" : `Edit /${draft.name}`}
        intro="Saved as SKILL.md inside .agents/skills in your home folder or the open project."
      >
        <div className="settings-grid" onChangeCapture={() => setSaved(false)}>
          <DropdownSelect
            label="Stored in"
            className="col-span-full"
            value={project == null ? "home" : draft.scope}
            isDisabled={editingOrigin != null}
            onChange={(value) => {
              setSaved(false);
              setDraft({ ...draft, scope: value === "home" || project == null ? "home" : "project" });
            }}
            options={
              project == null
                ? [{ id: "home", label: "Home" }]
                : [
                    { id: "project", label: "This project" },
                    { id: "home", label: "Home" },
                  ]
            }
          />
          <TextField
            label="Name"
            className="col-span-full"
            value={draft.name}
            isDisabled={editingOrigin != null}
            spellCheck={false}
            placeholder="review"
            onChange={(value) => setDraft({ ...draft, name: value })}
          />
          <TextField
            label="Description"
            className="col-span-full"
            value={draft.description}
            placeholder="When and why to use this skill"
            onChange={(value) => setDraft({ ...draft, description: value })}
          />
          <TextField
            label="Body"
            className="col-span-full"
            multiline
            rows={6}
            value={draft.body}
            placeholder="Markdown instructions injected when the skill is invoked…"
            onChange={(value) => setDraft({ ...draft, body: value })}
          />
        </div>
        <div className="settings-actions">
          <Button variant="default" disabled={!ready || draft.name.trim() === ""} onClick={save}>
            Save skill
          </Button>
          {editingOrigin != null ? (
            <Button variant="ghost" onClick={() => resetForm(project == null ? "home" : "project")}>
              Cancel
            </Button>
          ) : null}
        </div>
        {saved ? (
          <p className="text-sm text-ink" role="status">
            Skill saved.
          </p>
        ) : null}
      </Group>
    </>
  );
});
