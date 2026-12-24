import { useEffect, useState } from "react";
import type { SessionSummaryRow } from "@inhuman.tools/harness-contract";
import type { SessionRoot } from "@inhuman.tools/harness-model";
import { NEW_CONVERSATION, rowTitle } from "@inhuman.tools/harness-transcript/tape-read";
import {
  SessionRailBlock,
  type RowLight,
  type SessionRailBotGroup,
  type SessionRailItem,
} from "@inhuman.tools/harness-ui";
import { observer } from "mobx-react-lite";

import { useDial } from "../client/context.js";
import { LinkNotice } from "./link-notice.js";
import { looseSessionHref, projectNames, sessionHref } from "./path.js";
import { orderSessions, overviewList, shortAge } from "./session-order.js";
import {
  anySessionShapeSynced,
  combinedSessionLight,
  isDisplayableShapeSession,
  pendingApprovalSessionIds,
  shapeSessionsById,
  shapeSessionsForProject,
} from "./shape-sessions.js";

/** Thin MobX adapter projecting overview, project, and bot session lists into SessionRailBlock. */
export const SessionRail = observer(function SessionRailView({
  go,
  pane,
  selectedSessionId,
  onMint,
}: {
  readonly go: (href: string) => void;
  readonly pane:
    { readonly kind: "overview" } | { readonly kind: "project"; readonly path: string } | { readonly kind: "bots" };
  readonly selectedSessionId: string | null;
  readonly onMint: (path: string) => void;
}) {
  const dial = useDial();
  if (!dial.kernelConnected) {
    const opening =
      dial.attaching && (dial.requestedTarget.kind === "session" || dial.requestedTarget.kind === "project-session");
    return (
      <SessionRailBlock
        mode="connecting"
        navLabel="All projects"
        busy
        busyMessage={opening ? "Opening this session…" : null}
        onNavigate={go}
      />
    );
  }
  if (pane.kind === "bots") return <BotList go={go} selectedSessionId={selectedSessionId} />;
  if (pane.kind === "overview") return <OverviewSessions go={go} selectedSessionId={selectedSessionId} />;
  return <ProjectSessions path={pane.path} go={go} selectedSessionId={selectedSessionId} onMint={onMint} />;
});

const OverviewSessions = observer(function OverviewSessionsView({
  go,
  selectedSessionId,
}: {
  readonly go: (href: string) => void;
  readonly selectedSessionId: string | null;
}) {
  const dial = useDial();
  const [query, setQuery] = useState("");
  if (!dial.kernelConnected) return null;
  const pendingIds = pendingApprovalSessionIds(dial);
  const shapeById = shapeSessionsById(dial);
  const pathSet = new Set<string>(dial.kernelView.projectPaths);
  for (const row of shapeById.values()) {
    if (row.workspacePath !== "") pathSet.add(row.workspacePath);
  }
  const paths = [...pathSet];
  const names = projectNames(paths);
  const rows: { sessionId: string; path: string; project: string }[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    const project = names.get(path) ?? path;
    for (const shapeRow of shapeSessionsForProject(shapeById, path)) {
      const sessionId = shapeRow.sessionId;
      if (seen.has(sessionId)) continue;
      if (!isDisplayableShapeSession(shapeRow, pendingIds, sessionId === selectedSessionId)) continue;
      seen.add(sessionId);
      rows.push({ sessionId, path, project });
    }
  }
  const byId = new Map(rows.map((row) => [row.sessionId, row]));
  const lights = new Map(
    rows.map((row) => [row.sessionId, lightOf(dial, row.sessionId, shapeById.get(row.sessionId), pendingIds)]),
  );
  const ordered = overviewList(
    rows.map((row) => row.sessionId),
    (id) => lights.get(id) ?? "idle",
    (id) => lastMessageAt(shapeById.get(id)),
  );
  const needsAttention = ordered.some((id) => {
    const light = lights.get(id);
    return light === "waiting-for-you" || light === "running";
  });
  const needle = query.trim().toLowerCase();
  const shown =
    needle === ""
      ? ordered
      : ordered.filter((id) => {
          const row = byId.get(id);
          return (
            labelOf(dial, id, shapeById.get(id)).toLowerCase().includes(needle) ||
            (row?.project.toLowerCase().includes(needle) ?? false)
          );
        });
  const hasSource = anySessionShapeSynced(dial) || dial.projectRows.synced;
  const now = Date.now();
  const items: SessionRailItem[] = [];
  for (const sessionId of shown) {
    const row = byId.get(sessionId);
    if (row == null) continue;
    const attached = dial.session?.root.sessionId === sessionId ? dial.session.root : null;
    items.push(
      toRailItem({
        sessionId,
        selected: selectedSessionId === sessionId,
        href: sessionHref(row.path, sessionId),
        attached,
        shapeRow: shapeById.get(sessionId),
        light: lights.get(sessionId),
        now,
        project: row.project,
      }),
    );
  }
  return (
    <SessionRailBlock
      mode="overview"
      navLabel="All projects"
      heading={ordered.length === 0 ? "" : needsAttention ? "Needs attention" : "Recent"}
      showSearch={ordered.length > 8}
      searchQuery={query}
      onSearchChange={setQuery}
      emptyMessage={
        ordered.length === 0
          ? paths.length === 0
            ? "No projects yet."
            : hasSource
              ? "No sessions yet."
              : "Attaching…"
          : "No sessions match."
      }
      items={items}
      onNavigate={go}
    />
  );
});

const ProjectSessions = observer(function ProjectSessionsView({
  path,
  go,
  selectedSessionId,
  onMint,
}: {
  readonly path: string;
  readonly go: (href: string) => void;
  readonly selectedSessionId: string | null;
  readonly onMint: (path: string) => void;
}) {
  const dial = useDial();
  const [query, setQuery] = useState("");
  useEffect(() => {
    setQuery("");
  }, [path]);
  if (!dial.kernelConnected) return null;
  const pendingIds = pendingApprovalSessionIds(dial);
  const shapeById = shapeSessionsById(dial);
  const known = dial.kernelView.projectPaths;
  const name = projectNames(known.includes(path) ? known : [...known, path]).get(path) ?? path;
  const sessions: string[] = [];
  const seen = new Set<string>();
  for (const shapeRow of shapeSessionsForProject(shapeById, path)) {
    const id = shapeRow.sessionId;
    if (seen.has(id)) continue;
    if (!isDisplayableShapeSession(shapeRow, pendingIds, id === selectedSessionId)) continue;
    seen.add(id);
    sessions.push(id);
  }
  const lights = new Map(sessions.map((id) => [id, lightOf(dial, id, shapeById.get(id), pendingIds)]));
  const ordered = orderSessions(
    sessions,
    (id) => lights.get(id) ?? "idle",
    (id) => lastMessageAt(shapeById.get(id)),
  );
  const needle = query.trim().toLowerCase();
  const shown =
    needle === ""
      ? ordered
      : ordered.filter((id) => labelOf(dial, id, shapeById.get(id)).toLowerCase().includes(needle));
  const now = Date.now();
  const items = shown.map((sessionId) =>
    toRailItem({
      sessionId,
      selected: selectedSessionId === sessionId,
      href: sessionHref(path, sessionId),
      attached: dial.session?.root.sessionId === sessionId ? dial.session.root : null,
      shapeRow: shapeById.get(sessionId),
      light: lights.get(sessionId),
      now,
    }),
  );
  const hasSource = anySessionShapeSynced(dial) || dial.projectRows.synced || sessions.length > 0;
  const attachingMessage = hasSource
    ? null
    : dial.requestedTarget.kind === "session" || dial.requestedTarget.kind === "project-session"
      ? "Opening this session…"
      : "Attaching…";
  return (
    <SessionRailBlock
      mode="project"
      navLabel="All projects"
      heading={name}
      headingTitle={path}
      onMint={() => onMint(path)}
      mintLabel={`New session in ${name}`}
      mintDisabled={dial.link != null}
      notice={dial.session == null && dial.link != null ? <LinkNotice /> : null}
      attachingMessage={attachingMessage}
      showSearch={sessions.length > 8}
      searchQuery={query}
      onSearchChange={setQuery}
      emptyMessage={sessions.length === 0 ? "No sessions yet." : "No sessions match."}
      items={items}
      onNavigate={go}
    />
  );
});

const BotList = observer(function BotListView({
  go,
  selectedSessionId,
}: {
  readonly go: (href: string) => void;
  readonly selectedSessionId: string | null;
}) {
  const dial = useDial();
  if (!dial.kernelConnected) return null;
  const kernelView = dial.kernelView;
  const projects = kernelView.projectPaths;
  const names = projectNames(projects);
  const pendingIds = pendingApprovalSessionIds(dial);
  const shapeById = shapeSessionsById(dial);
  const groups: SessionRailBotGroup[] = [
    { key: "", name: "Global", bots: Object.entries(kernelView.botsRoster), href: looseSessionHref },
    ...projects.map((path) => ({
      key: path,
      name: names.get(path) ?? path,
      bots: Object.entries(dial.projectViewFor(path)?.botsRoster ?? {}),
      href: (sessionId: string) => sessionHref(path, sessionId),
    })),
  ]
    .filter((group) => group.bots.length > 0)
    .map((group) => ({
      key: group.key,
      name: group.name,
      rows: group.bots.map(([name, sessionId]) => ({
        key: name,
        href: group.href(sessionId),
        label: name,
        light: lightOf(dial, sessionId, shapeById.get(sessionId), pendingIds),
        selected: selectedSessionId === sessionId,
      })),
    }));
  return (
    <SessionRailBlock
      mode="bots"
      navLabel="All projects"
      heading="Bots"
      emptyMessage="No bots."
      botGroups={groups}
      onNavigate={go}
    />
  );
});

function toRailItem({
  sessionId,
  selected,
  href,
  attached,
  shapeRow,
  light,
  now,
  project,
}: {
  readonly sessionId: string;
  readonly selected: boolean;
  readonly href: string;
  readonly attached: SessionRoot | null;
  readonly shapeRow?: SessionSummaryRow;
  readonly light?: RowLight;
  readonly now: number;
  readonly project?: string;
}): SessionRailItem {
  const label = rowTitle({
    live: attached?.title ?? "",
    title: shapeRow?.title ?? "",
    lastPrompt: "",
  });
  return {
    key: sessionId,
    href,
    label,
    light: light ?? combinedSessionLight(attached, undefined, shapeRow, new Set(), sessionId),
    selected,
    title: label === NEW_CONVERSATION ? sessionId : label,
    age: shortAge(shapeRow?.lastActiveAtMs, now),
    detail: project,
  };
}

function lightOf(
  dial: ReturnType<typeof useDial>,
  sessionId: string,
  shapeRow?: SessionSummaryRow,
  pendingIds: ReadonlySet<string> = new Set(),
): RowLight {
  return combinedSessionLight(
    dial.session?.root.sessionId === sessionId ? dial.session.root : null,
    undefined,
    shapeRow,
    pendingIds,
    sessionId,
  );
}

function labelOf(dial: ReturnType<typeof useDial>, sessionId: string, shapeRow?: SessionSummaryRow): string {
  const attached = dial.session?.root.sessionId === sessionId ? dial.session.root : null;
  return rowTitle({
    live: attached?.title ?? "",
    title: shapeRow?.title ?? "",
    lastPrompt: "",
  });
}

/** No message yet means just minted: newest of its band. */
function lastMessageAt(shapeRow?: SessionSummaryRow): number {
  return shapeRow?.lastActiveAtMs ?? Number.POSITIVE_INFINITY;
}
