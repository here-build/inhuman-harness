import type { ReactNode } from "react";

import { Button } from "../primitives/button.js";
import { TextField } from "../primitives/text-field.js";

/** Cell rendering for one ask / soft-deny permission matrix column. */
export interface PermissionCellView {
  readonly text: string;
  readonly title: string;
  readonly layer: string;
}

/** One policy class row in the permissions matrix table. */
export interface PermissionClassRowView {
  readonly id: string;
  readonly ask: PermissionCellView;
  readonly softDeny: PermissionCellView;
}

/** Active acknowledgement flag row displayed in the permissions inspector. */
export interface PermissionFlagRowView {
  readonly label: string;
  readonly why: string;
  readonly layer: string;
}

/** Stored grant or acknowledgement row displayed in the permissions inspector. */
export interface StoredPermissionRowView {
  readonly id: string;
  readonly scope: string;
  readonly label: string;
  readonly created: string;
  readonly expires: string;
  readonly source: string;
  readonly revocable: boolean;
  readonly sourceLabel?: string;
}

/** Pure presentation data for the permissions inspector body. */
export interface PermissionsBodyView {
  readonly mode: string;
  readonly warnings: readonly string[];
  readonly classes: readonly PermissionClassRowView[];
  readonly grants: readonly StoredPermissionRowView[];
  readonly flags: readonly PermissionFlagRowView[];
  readonly acks: readonly StoredPermissionRowView[];
}

/** Structured explanation returned from probing a command, path, or MCP tool. */
export interface ExplainResultView {
  readonly outcome: string;
  readonly reason: string;
  readonly classes: string;
  readonly resolver: string;
  readonly grant: string;
  readonly ack: string;
}

export function LayerBadge({ layer }: { readonly layer: string }) {
  return (
    <span className="layer-badge" data-layer={layer}>
      {layer}
    </span>
  );
}

export function StoredPermissionList<Row extends StoredPermissionRowView>({
  title,
  rows,
  empty,
  busy,
  onRevoke,
}: {
  readonly title: string;
  readonly rows: readonly Row[];
  readonly empty: string;
  readonly busy: boolean;
  readonly onRevoke: (row: Row) => void;
}) {
  return (
    <section className="permissions-section" aria-label={title}>
      <h3 className="permissions-heading">{title}</h3>
      {rows.length === 0 ? <p className="permissions-subtle">{empty}</p> : null}
      {rows.map((row) => (
        <article key={row.id} className="settings-row">
          <div className="settings-row-main">
            <div className="settings-grow">
              <p className="permissions-grant-title">{row.label}</p>
              <p className="permissions-grant-meta">
                {row.scope} · created {row.created} · {row.expires} · {row.source}
              </p>
            </div>
            {row.revocable ? (
              <Button
                variant="secondary"
                disabled={busy}
                aria-label={`Revoke ${row.label}`}
                onClick={() => onRevoke(row)}
              >
                Revoke
              </Button>
            ) : (
              <span className="permissions-subtle">{row.sourceLabel ?? "Policy config"}</span>
            )}
          </div>
        </article>
      ))}
    </section>
  );
}

export interface PermissionsBodyBlockProps<Row extends StoredPermissionRowView> {
  readonly view: PermissionsBodyView & {
    readonly grants: readonly Row[];
    readonly acks: readonly Row[];
  };
  readonly busy: boolean;
  readonly onRevoke: (row: Row) => void;
  readonly children?: ReactNode;
}

/** Diagnostic table rendering the resolved Ask / Soft-deny cells per policy class. */
export function PermissionsMatrixBlock({
  mode,
  classes,
}: {
  readonly mode: string;
  readonly classes: readonly PermissionClassRowView[];
}) {
  return (
    <section aria-label="Mode and classes">
      <h3 className="permissions-heading">
        Effective matrix (<span className="permissions-mode">{mode}</span>)
      </h3>
      <table className="permissions-table">
        <thead>
          <tr>
            <th scope="col">Class</th>
            <th scope="col">Ask</th>
            <th scope="col">Soft-deny</th>
          </tr>
        </thead>
        <tbody>
          {classes.map((row) => (
            <tr key={row.id}>
              <th scope="row" className="mono">
                {row.id}
              </th>
              <td title={row.ask.title}>
                {row.ask.text} <LayerBadge layer={row.ask.layer} />
              </td>
              <td title={row.softDeny.title}>
                {row.softDeny.text} <LayerBadge layer={row.softDeny.layer} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** Renders the resolved policy matrix, stored grants, active flags, and stored acknowledgements. */
export function PermissionsBodyBlock<Row extends StoredPermissionRowView>({
  view,
  busy,
  onRevoke,
  children,
}: PermissionsBodyBlockProps<Row>) {
  return (
    <>
      {view.warnings.map((warning) => (
        <p key={warning} className="permissions-warning" role="status">
          {warning}
        </p>
      ))}
      <PermissionsMatrixBlock mode={view.mode} classes={view.classes} />
      <StoredPermissionList
        title="Stored grants"
        rows={view.grants}
        empty="No stored grants."
        busy={busy}
        onRevoke={onRevoke}
      />
      <section className="permissions-section" aria-label="Flags in force">
        <h3 className="permissions-heading">Needs acknowledgement</h3>
        {view.flags.length === 0 ? <p className="permissions-subtle">No flags in force.</p> : null}
        {view.flags.map((flag) => (
          <p key={`${flag.layer}\0${flag.label}`} className="permissions-flag">
            {flag.label} <LayerBadge layer={flag.layer} />
            {flag.why === "" ? null : <span className="permissions-flag-why"> — {flag.why}</span>}
          </p>
        ))}
      </section>
      <StoredPermissionList
        title="Stored acknowledgements"
        rows={view.acks}
        empty="No stored acknowledgements."
        busy={busy}
        onRevoke={onRevoke}
      />
      {children}
    </>
  );
}

/** Renders the `<dl>` output of a permission explain probe. */
export function ExplainResultBlock({ lines }: { readonly lines: ExplainResultView }) {
  return (
    <dl className="permissions-explain" aria-label="Explain result">
      <dt>Outcome</dt>
      <dd>{lines.outcome}</dd>
      <dt>Why</dt>
      <dd>{lines.reason}</dd>
      {lines.classes === "" ? null : (
        <>
          <dt>Classes</dt>
          <dd>{lines.classes}</dd>
        </>
      )}
      {lines.resolver === "" ? null : (
        <>
          <dt>Resolver</dt>
          <dd>{lines.resolver}</dd>
        </>
      )}
      {lines.grant === "" ? null : (
        <>
          <dt>Grant</dt>
          <dd>{lines.grant}</dd>
        </>
      )}
      {lines.ack === "" ? null : (
        <>
          <dt>Acknowledgement</dt>
          <dd>{lines.ack}</dd>
        </>
      )}
    </dl>
  );
}

export interface PermissionsExplainBlockProps {
  readonly probeId: string;
  readonly probeHelpId: string;
  readonly noticeId: string;
  readonly hasNotice: boolean;
  readonly canExplain: boolean;
  readonly probe: string;
  readonly lines: ExplainResultView | null;
  readonly onProbeChange: (value: string) => void;
  readonly onSubmit: () => void;
}

/** Pure probe section for testing what policy decision a command, path, or MCP tool receives. */
export function PermissionsExplainBlock({
  probeId,
  probeHelpId,
  noticeId,
  hasNotice,
  canExplain,
  probe,
  lines,
  onProbeChange,
  onSubmit,
}: PermissionsExplainBlockProps) {
  const describedBy =
    [canExplain ? null : probeHelpId, hasNotice ? noticeId : null].filter(Boolean).join(" ") || undefined;

  return (
    <section aria-label="Explain">
      <h3 className="permissions-heading">What would happen?</h3>
      <form
        className="permissions-probe-form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit();
        }}
      >
        <TextField
          id={probeId}
          label="Command, path or mcp:server/tool"
          className="permissions-probe-field"
          inputClassName="mono"
          aria-describedby={describedBy}
          placeholder="git push, ~/.ssh/config, mcp:gmail/send_email"
          value={probe}
          onChange={onProbeChange}
        />
        <Button type="submit" variant="secondary" disabled={!canExplain || probe.trim() === ""}>
          Explain
        </Button>
      </form>
      {canExplain ? null : (
        <p id={probeHelpId} className="permissions-subtle">
          Open a session to explain a call.
        </p>
      )}
      {lines == null ? null : <ExplainResultBlock lines={lines} />}
    </section>
  );
}
