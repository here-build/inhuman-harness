import type { UiActionTarget, UiNode, UiStatus, UiTone } from "@inhuman.tools/harness-core";

import { cn } from "../lib/cn.js";
import { Button } from "../primitives/button.js";

export interface UiNodeViewProps {
  readonly node: UiNode;
  readonly onAction?: (target: UiActionTarget) => void;
  readonly className?: string;
}

const TONE_CLASS: Record<UiTone, string> = {
  neutral: "ui-node-tone-neutral",
  info: "ui-node-tone-info",
  success: "ui-node-tone-success",
  warning: "ui-node-tone-warning",
  danger: "ui-node-tone-danger",
  muted: "ui-node-tone-muted",
};

const STATUS_META: Record<UiStatus, { readonly sigil: string; readonly tone: UiTone }> = {
  pending: { sigil: "○", tone: "muted" },
  active: { sigil: "◐", tone: "info" },
  limbo: { sigil: "?", tone: "warning" },
  completed: { sigil: "✓", tone: "success" },
  dropped: { sigil: "·", tone: "muted" },
  blocked: { sigil: "⊘", tone: "warning" },
  exhausted: { sigil: "!", tone: "danger" },
  failed: { sigil: "■", tone: "danger" },
};

function resolveTone(tone: UiTone | undefined): UiTone {
  return tone ?? "neutral";
}

function assertNever(value: never): never {
  throw new Error(`Unhandled UiNode variant: ${JSON.stringify(value)}`);
}

/**
 * Pure Graphic Precision renderer for the closed 10-variant `UiNode` AST.
 * Emits zero raw HTML or inline `<style>` tags; interactive actions delegate
 * strictly through `onAction` with typed `UiActionTarget` payloads.
 */
export function UiNodeView({ node, onAction, className }: UiNodeViewProps) {
  switch (node.type) {
    case "empty":
      return null;

    case "text": {
      const tone = resolveTone(node.tone);
      return (
        <span
          className={cn("ui-node", "ui-node-text", TONE_CLASS[tone], className)}
          data-ui-node="text"
          data-tone={tone}
        >
          {node.content}
        </span>
      );
    }

    case "badge": {
      const tone = resolveTone(node.tone);
      return (
        <span
          className={cn("ui-node", "ui-node-badge", "label", TONE_CLASS[tone], className)}
          data-ui-node="badge"
          data-tone={tone}
        >
          {node.label}
        </span>
      );
    }

    case "status_item": {
      const meta = STATUS_META[node.status];
      return (
        <span
          className={cn("ui-node", "ui-node-status-item", TONE_CLASS[meta.tone], className)}
          data-ui-node="status_item"
          data-status={node.status}
          data-tone={meta.tone}
        >
          <span className="ui-node-status-sigil" aria-hidden="true">
            {meta.sigil}
          </span>
          <span className="ui-node-status-label">{node.label}</span>
          {node.detail ? <span className="ui-node-status-detail"> · {node.detail}</span> : null}
        </span>
      );
    }

    case "key_value": {
      const tone = resolveTone(node.tone);
      return (
        <span className={cn("ui-node", "ui-node-kv", className)} data-ui-node="key_value" data-tone={tone}>
          <span className="ui-node-kv-key">{node.key}:</span>{" "}
          <span className={cn("ui-node-kv-value", TONE_CLASS[tone])}>{node.value}</span>
        </span>
      );
    }

    case "progress": {
      const meta = node.status ? STATUS_META[node.status] : { sigil: "◐", tone: "info" as const };
      const isDeterminate = node.total !== undefined;
      const safeMax = node.total !== undefined && node.total > 0 ? node.total : 1;
      const clampedValue = node.total !== undefined ? Math.max(0, Math.min(node.current, node.total)) : undefined;
      const readout = isDeterminate ? `${node.current} / ${node.total}` : `${node.current} · in progress`;
      return (
        <div
          className={cn("ui-node", "ui-node-progress", TONE_CLASS[meta.tone], className)}
          data-ui-node="progress"
          data-status={node.status}
          data-tone={meta.tone}
          data-indeterminate={isDeterminate ? undefined : "true"}
        >
          <div className="ui-node-progress-head">
            <span className="ui-node-progress-label">
              {node.status ? (
                <span className="ui-node-status-sigil" aria-hidden="true">
                  {meta.sigil}{" "}
                </span>
              ) : null}
              {node.label}
            </span>
            <span className="ui-node-progress-readout">{readout}</span>
          </div>
          {isDeterminate ? (
            <progress className="ui-node-progress-bar" aria-label={node.label} value={clampedValue} max={safeMax} />
          ) : (
            <progress className="ui-node-progress-bar" aria-label={`${node.label} in progress`} />
          )}
        </div>
      );
    }

    case "list": {
      const ListTag = node.ordered ? "ol" : "ul";
      return (
        <ListTag
          className={cn("ui-node", "ui-node-list", className)}
          data-ui-node="list"
          data-ordered={node.ordered ? "true" : undefined}
        >
          {node.items.map((item, index) => (
            <li key={`${item.type}-${index}`} className="ui-node-list-item">
              <UiNodeView node={item} onAction={onAction} />
            </li>
          ))}
        </ListTag>
      );
    }

    case "diff": {
      const beforeLines = node.before === "" ? [] : node.before.split("\n");
      const afterLines = node.after === "" ? [] : node.after.split("\n");
      return (
        <div className={cn("ui-node", "ui-node-diff", className)} data-ui-node="diff">
          {node.label ? <div className="ui-node-diff-label label">{node.label}</div> : null}
          <pre className="ui-node-diff-body mono">
            {beforeLines.map((line, index) => (
              <span key={`del-${index}`} className="ui-node-diff-line ui-node-diff-removed">
                {`- ${line}`}
              </span>
            ))}
            {afterLines.map((line, index) => (
              <span key={`add-${index}`} className="ui-node-diff-line ui-node-diff-added">
                {`+ ${line}`}
              </span>
            ))}
          </pre>
        </div>
      );
    }

    case "action": {
      const tone = resolveTone(node.tone);
      const isDisabled = Boolean(node.disabled);
      return (
        <Button
          variant={tone === "danger" ? "danger" : "secondary"}
          disabled={isDisabled}
          className={cn("ui-node", "ui-node-action", TONE_CLASS[tone], className)}
          data-ui-node="action"
          data-tone={tone}
          data-action-type={node.target.type}
          onClick={() => {
            if (!isDisabled) onAction?.(node.target);
          }}
        >
          {node.label}
        </Button>
      );
    }

    case "stack": {
      const gap = node.gap ?? "none";
      return (
        <div
          className={cn("ui-node", "ui-node-stack", className)}
          data-ui-node="stack"
          data-direction={node.direction}
          data-gap={gap}
        >
          {node.children.map((child, index) => (
            <UiNodeView key={`${child.type}-${index}`} node={child} onAction={onAction} />
          ))}
        </div>
      );
    }

    default:
      return assertNever(node);
  }
}
