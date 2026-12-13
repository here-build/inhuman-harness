import type { ReactNode } from "react";
import { IconPlus, IconQuestionMark } from "@tabler/icons-react";

import { Button } from "../primitives/button.js";
import { FieldInput, Label, SearchField } from "../primitives/form-controls.js";
import { glyph } from "../primitives/glyph.js";
import { Link } from "../primitives/navigation.js";
import { useVoice } from "../voice/index.js";

/** Liveness indicator rendered beside a session row in the rail. */
export type RowLight = "running" | "waiting-for-you" | "question" | "idle";

/** Hover explanation for a finished session whose last message has questions or suggestions. */
export const QUESTION_LIGHT_TITLE = "Agent finished work, but its last message has questions or suggestions";

/** Pure presentation model for one session row in the sidebar rail. */
export interface SessionRailItem {
  readonly key: string;
  readonly href: string;
  readonly label: string;
  readonly light: RowLight;
  readonly selected: boolean;
  readonly title?: string;
  readonly age?: string;
  readonly detail?: string;
}

/** Grouped bot sessions shown under the Bots rail pane. */
export interface SessionRailBotGroup {
  readonly key: string;
  readonly name: string;
  readonly rows: readonly SessionRailItem[];
}

export interface SessionRailBlockProps {
  readonly navLabel?: string;
  readonly busy?: boolean;
  readonly busyMessage?: string | null;
  readonly heading?: string;
  readonly headingTitle?: string;
  readonly mode: "overview" | "project" | "bots" | "connecting";
  readonly onMint?: () => void;
  readonly mintLabel?: string;
  readonly mintDisabled?: boolean;
  readonly notice?: ReactNode;
  readonly attachingMessage?: string | null;
  readonly showSearch?: boolean;
  readonly searchQuery?: string;
  readonly onSearchChange?: (value: string) => void;
  readonly searchLabel?: string;
  readonly emptyMessage?: string;
  readonly items?: readonly SessionRailItem[];
  readonly botGroups?: readonly SessionRailBotGroup[];
  readonly onNavigate: (href: string) => void;
}

const rowClass = "touch-target rail-session-row";

/**
 * Pure session-list rail block supporting overview, project, bots, and initial connecting views.
 */
export function SessionRailBlock({
  navLabel,
  busy = false,
  busyMessage = null,
  heading = "",
  headingTitle,
  mode,
  onMint,
  mintLabel,
  mintDisabled = false,
  notice,
  attachingMessage = null,
  showSearch = false,
  searchQuery = "",
  onSearchChange,
  searchLabel = "Filter sessions",
  emptyMessage = "",
  items = [],
  botGroups = [],
  onNavigate,
}: SessionRailBlockProps) {
  const voice = useVoice();
  const ariaLabel = navLabel ?? voice.workspace.sessionsLabel;

  if (mode === "connecting" || busy) {
    return (
      <nav className="rail-busy" aria-label={ariaLabel} aria-busy="true">
        {busyMessage == null || busyMessage === "" ? null : (
          <p className="rail-busy-message" role="status">
            {busyMessage}
          </p>
        )}
      </nav>
    );
  }

  if (mode === "bots") {
    return (
      <nav className="rail-nav" aria-label={ariaLabel}>
        <header className="rail-head">
          <h2 className="rail-heading">{heading}</h2>
        </header>
        {botGroups.length === 0 ? (
          <p className="rail-empty-notice">{emptyMessage}</p>
        ) : (
          <ul className="rail-list rail-list-bots">
            {botGroups.map((group) => (
              <li key={group.key}>
                <p className="rail-group-title" title={group.key || undefined}>
                  {group.name}
                </p>
                <ul>
                  {group.rows.map((row) => (
                    <RailRow key={row.key} row={row} onNavigate={onNavigate} />
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        )}
      </nav>
    );
  }

  if (mode === "overview") {
    return (
      <nav className="rail-nav" aria-label={ariaLabel}>
        {heading === "" && items.length === 0 && !showSearch ? (
          <p className="rail-empty-overview" role="status">
            {emptyMessage}
          </p>
        ) : (
          <>
            <header className="rail-head">
              <h2 className="rail-heading">{heading}</h2>
            </header>
            <div className="rail-panel">
              {showSearch && onSearchChange != null ? (
                <SearchField className="rail-search" value={searchQuery} onChange={onSearchChange}>
                  <Label>{searchLabel}</Label>
                  <FieldInput />
                </SearchField>
              ) : null}
              {items.length === 0 ? (
                <p className="rail-empty-list">{emptyMessage}</p>
              ) : (
                <ul className="rail-list">
                  {items.map((row) => (
                    <RailRow key={row.key} row={row} onNavigate={onNavigate} />
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </nav>
    );
  }

  return (
    <nav className="rail-nav" aria-label={ariaLabel}>
      <header className="rail-head rail-head-split">
        <h2 className="rail-heading rail-heading-truncate" title={headingTitle}>
          {heading}
        </h2>
        {onMint == null ? null : (
          <Button
            variant="ghost"
            className="rail-mint-btn"
            aria-label={mintLabel ?? voice.workspace.newSessionLabel}
            disabled={mintDisabled}
            onClick={onMint}
          >
            <IconPlus {...glyph} aria-hidden />
          </Button>
        )}
      </header>
      {notice}
      {attachingMessage != null ? (
        <p className="rail-empty-notice" role="status">
          {attachingMessage}
        </p>
      ) : (
        <div className="rail-panel">
          {showSearch && onSearchChange != null ? (
            <SearchField className="rail-search" value={searchQuery} onChange={onSearchChange}>
              <Label>{searchLabel}</Label>
              <FieldInput />
            </SearchField>
          ) : null}
          {items.length === 0 ? (
            <p className="rail-empty-list">{emptyMessage}</p>
          ) : (
            <ul className="rail-list">
              {items.map((row) => (
                <RailRow key={row.key} row={row} onNavigate={onNavigate} />
              ))}
            </ul>
          )}
        </div>
      )}
    </nav>
  );
}

function RailRow({ row, onNavigate }: { readonly row: SessionRailItem; readonly onNavigate: (href: string) => void }) {
  const title = row.title ?? row.label;
  const detail = row.detail ?? "";
  const age = row.age ?? "";
  const baseTitle = detail === "" ? title : `${title} — ${detail}`;
  const rowTitle = row.light === "question" ? `${baseTitle} — ${QUESTION_LIGHT_TITLE}` : baseTitle;

  return (
    <li title={rowTitle}>
      <Link
        className={rowClass}
        href={row.href}
        aria-current={row.selected ? "page" : undefined}
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onNavigate(row.href);
        }}
      >
        <SessionLight light={row.light} />
        <span className="rail-session-label">{row.label}</span>
        {detail === "" ? null : <span className="rail-session-detail">{detail}</span>}
        {age === "" ? null : <time className="rail-session-age">{age}</time>}
      </Link>
    </li>
  );
}

/** Visual indicator for a session's current state (running dots, approval question, muted question, or spacer). */
export function SessionLight({ light }: { readonly light: RowLight }) {
  switch (light) {
    case "running":
      return (
        <span role="img" aria-label="running" title="Running" className="rail-light" data-state="running">
          <span aria-hidden className="rail-light-dots">
            <span className="rail-light-dot" />
            <span className="rail-light-dot" />
            <span className="rail-light-dot" />
            <span className="rail-light-dot" />
          </span>
        </span>
      );
    case "waiting-for-you":
      return (
        <span
          role="img"
          aria-label="waiting for approval"
          title="Waiting for approval"
          className="rail-light"
          data-state="waiting-for-you"
        >
          <IconQuestionMark size={13} stroke={2.5} aria-hidden className="rail-light-glyph" />
        </span>
      );
    case "question":
      return (
        <span
          role="img"
          aria-label={QUESTION_LIGHT_TITLE}
          title={QUESTION_LIGHT_TITLE}
          className="rail-light"
          data-state="question"
        >
          <IconQuestionMark size={13} stroke={1.75} aria-hidden className="rail-light-glyph" />
        </span>
      );
    case "idle":
      return <span aria-hidden className="rail-light" />;
  }
}
