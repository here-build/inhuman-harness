import { useId, useState } from "react";
import { PermissionsBodyBlock, PermissionsExplainBlock } from "@inhuman.tools/harness-ui";
import { observer } from "mobx-react-lite";

import {
  explain,
  permissionsFromState,
  permissionsView,
  revokeGrantRow,
  type ExplainLines,
} from "./permissions-view.js";
import { useDial } from "../client/context.js";

/** Live settings panel wiring Electric grants/policy layers and HTTP oRPC v2 policy RPCs into harness-ui blocks. */
export const PermissionsPanel = observer(function PermissionsPanelView() {
  const dial = useDial();
  const kernel = dial.kernel;
  const root = dial.session?.root;
  const sessionId = dial.attachedSessionId;
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [probe, setProbe] = useState("");
  const probeId = useId();
  const probeHelpId = useId();
  const noticeId = useId();
  const [lines, setLines] = useState<ExplainLines | null>(null);

  if (kernel == null) return <p className="text-sm text-subtle">The daemon is not connected.</p>;

  const mode = root?.permissionMode ?? root?.standingPermissionMode ?? kernel.root.defaultPermissionMode;
  const activeProjectPath = root?.path ?? dial.project?.root.path ?? "";
  const projectRow =
    activeProjectPath === ""
      ? null
      : (dial.projectRows?.list.find(
          (row) => row.workspacePath === activeProjectPath || row.projectId === activeProjectPath,
        ) ?? null);
  const data = permissionsFromState({
    mode,
    kernelAuthorizationJson: kernel.root.authorizationJson,
    session: root,
    projectRow,
    kernelMeta: dial.kernelMeta?.list[0] ?? null,
    grantRows: dial.grants?.list ?? [],
    nowMs: Date.now(),
  });
  const view = permissionsView(data);
  const disabledWrites = dial.link != null;

  return (
    <>
      {notice === "" ? null : (
        <p id={noticeId} className="text-sm text-danger" role="status">
          {notice}
        </p>
      )}
      <PermissionsBodyBlock
        view={view}
        busy={busy || disabledWrites}
        onRevoke={(row) => {
          setBusy(true);
          setNotice("");
          void revokeGrantRow(dial.control.grants, row.id)
            .then((revoked) => {
              if (!revoked) setNotice("Not revoked.");
              return undefined;
            })
            .catch((error: unknown) => setNotice(error instanceof Error ? error.message : "Not revoked."))
            .finally(() => setBusy(false));
        }}
      >
        <PermissionsExplainBlock
          probeId={probeId}
          probeHelpId={probeHelpId}
          noticeId={noticeId}
          hasNotice={notice !== ""}
          canExplain={sessionId != null && !disabledWrites}
          probe={probe}
          lines={lines}
          onProbeChange={setProbe}
          onSubmit={() => {
            if (sessionId == null || disabledWrites) return;
            setNotice("");
            void explain(dial.runtime.policy, sessionId, probe, view.mode)
              .then(setLines)
              .catch((error: unknown) => setNotice(error instanceof Error ? error.message : "Could not explain."));
          }}
        />
      </PermissionsBodyBlock>
    </>
  );
});

export {
  PermissionsBodyBlock as PermissionsBody,
  ExplainResultBlock as ExplainResult,
} from "@inhuman.tools/harness-ui";
