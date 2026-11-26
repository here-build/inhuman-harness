import { useEffect, useState } from "react";
import { DropdownSelect } from "@inhuman.tools/harness-ui/primitives/anchored";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { Empty, isDaemonReady, Notice, openProject, runControl } from "./shared.js";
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
        setDraft({ scope: effectiveScope, name: "", description: "", body: "" });
      }
      return undefined;
    });
  };
  return (
    <>
      <Notice message={notice} />
      <p className="text-sm text-muted">
        {project == null
          ? "Home skills. Open a project to edit that project’s skills."
          : "A folder in the drawer is on. Removing it takes the skill off the next session."}
      </p>
      <div className="settings-list">
        {rows.length === 0 ? <Empty>No skills.</Empty> : null}
        {rows.map((skill) => (
          <article key={skill.location} className="settings-row">
            <div className="settings-row-main">
              <div className="settings-grow">
                <p className="truncate text-sm font-strong">
                  {skill.invoke === skill.name ? skill.name : `${skill.name} · /${skill.invoke}`}
                </p>
                <p className="truncate text-sm text-muted">{skill.description}</p>
                <p className="truncate text-sm text-subtle">
                  {skill.scope === "home" ? "Home" : "Project"} · {skill.location}
                </p>
              </div>
              <Button
                variant="secondary"
                disabled={!ready}
                aria-label={`Remove ${skill.name}`}
                onClick={() => {
                  setSaved(false);
                  setNotice("");
                  void runControl(ready, () => {
                    if (skill.scope === "project" && project != null) {
                      const projectId = resolveProjectId(dial, project) ?? project;
                      return dial.control.projects.skills.delete({ projectId, name: skill.name });
                    }
                    return dial.control.skills.delete({ name: skill.name });
                  }).then((error) => {
                    setNotice(error);
                    return undefined;
                  });
                }}
              >
                Remove
              </Button>
            </div>
          </article>
        ))}
      </div>
      <div className="settings-grid" onChangeCapture={() => setSaved(false)}>
        <DropdownSelect
          label="Where"
          className="col-span-full"
          value={project == null ? "home" : draft.scope}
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
          spellCheck={false}
          placeholder="review"
          onChange={(value) => setDraft({ ...draft, name: value })}
        />
        <TextField
          label="Description"
          className="col-span-full"
          value={draft.description}
          onChange={(value) => setDraft({ ...draft, description: value })}
        />
        <TextField
          label="Body"
          className="col-span-full"
          multiline
          rows={5}
          value={draft.body}
          onChange={(value) => setDraft({ ...draft, body: value })}
        />
      </div>
      <Button variant="secondary" disabled={!ready || draft.name.trim() === ""} onClick={save}>
        Save skill
      </Button>
      {saved ? (
        <p className="text-sm text-ink" role="status">
          Skill saved.
        </p>
      ) : null}
    </>
  );
});
