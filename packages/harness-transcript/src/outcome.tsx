import { glyph, useVoice } from "@inhuman.tools/harness-ui";
import { IconLoader2 } from "@tabler/icons-react";

import type { ToolOutcome } from "./tool-receipt.js";

/** Tool and workflow leaf lifecycle badge (`live`, `failed`, or nothing when `ok`). */
export function Outcome({ outcome }: { readonly outcome: ToolOutcome }) {
  const voice = useVoice();
  if (outcome === "ok") return null;
  if (outcome === "live") {
    return (
      <span className="tool-outcome" data-outcome="live" role="status" aria-label={voice.transcript.outcomeLiveLabel}>
        <IconLoader2 className="tool-spinner" {...glyph} aria-hidden />
        <span className="tool-live-label" data-label={voice.transcript.outcomeLiveLabel} aria-hidden="true" />
      </span>
    );
  }
  return (
    <span className="tool-outcome label" data-outcome="failed">
      {voice.transcript.outcomeFailedLabel}
    </span>
  );
}
