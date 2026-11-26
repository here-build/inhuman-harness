import { useId, useState } from "react";
import { RegistrySearchBlock as RegistrySearch, type ConnectInitialFlow } from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import { ConnectionRow, isMcp, listedConnections, Notice, report, Success, useConnectionRun } from "./shared.js";
import { ConnectStep } from "../connect-step.js";

/** MCP server connections and official-registry search view. */
export const McpServers = observer(function McpView() {
  const noticeId = useId();
  const { dial, ready, flowPort, notice, setNotice, success, run, reconnect, flow } = useConnectionRun();
  const [adding, setAdding] = useState(false);
  const [adopting, setAdopting] = useState(false);
  const [activeFlow, setActiveFlow] = useState<{
    readonly flow: ConnectInitialFlow;
    readonly name: string;
    readonly input: string;
  } | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const servers = listedConnections(dial).filter(([, spec]) => isMcp(spec));
  const adopt = (body: { readonly name?: string; readonly input: string }, closeForm: boolean) => {
    if (!ready || adopting) return;
    setNotice("");
    setAdopting(true);
    void dial.control.connections
      .create({
        source: { kind: "mcp", input: body.input },
        ...(body.name === undefined ? {} : { name: body.name }),
      })
      .then(
        (result) => {
          setAdopting(false);
          if (result.status === "needs_input") {
            setActiveFlow({
              name: body.name ?? "",
              input: body.input,
              flow: {
                flowId: result.flowId,
                step: result.step,
                ...(result.expiresAtMs === undefined ? {} : { expiresAtMs: result.expiresAtMs }),
              },
            });
            return undefined;
          }
          if (result.status === "cancelled") {
            setNotice("Cancelled.");
            return undefined;
          }
          if (closeForm) {
            setAdding(false);
            setEndpoint("");
          }
          return undefined;
        },
        (error: unknown) => {
          setAdopting(false);
          return report(setNotice, error);
        },
      );
  };
  if (flow != null) return flow;
  if (activeFlow != null && flowPort != null) {
    return (
      <ConnectStep
        key={activeFlow.flow.flowId}
        start={{ driver: "mcp-http", name: activeFlow.name, mcpInput: activeFlow.input }}
        port={flowPort}
        initialFlow={activeFlow.flow}
        submitLabel="Continue"
        onDone={() => {
          setActiveFlow(null);
          setAdding(false);
          setEndpoint("");
        }}
        onCancel={() => setActiveFlow(null)}
      />
    );
  }
  return (
    <>
      <Notice id={noticeId} message={notice} />
      <Success message={success} />
      <RegistrySearch
        noticeId={notice === "" ? undefined : noticeId}
        searchMcp={ready ? (input) => dial.control.registries.searchMcp(input) : null}
        rows={servers}
        disabled={!ready || adopting}
        onNotice={setNotice}
        onAdopt={(hit) => adopt({ name: hit.title, input: hit.install }, false)}
      />
      <div className="settings-actions">
        <Button variant="secondary" disabled={!ready} onClick={() => setAdding((open) => !open)}>
          Add MCP
        </Button>
      </div>
      {adding ? (
        <div className="text-sm">
          <TextField
            label="URL or command"
            value={endpoint}
            inputClassName="mono"
            aria-describedby={notice === "" ? undefined : noticeId}
            placeholder="https://… or npx @scope/server"
            spellCheck={false}
            onChange={setEndpoint}
          />
          <Button
            className="mt-2"
            variant="secondary"
            disabled={adopting || endpoint.trim() === ""}
            onClick={() => adopt({ input: endpoint.trim() }, true)}
          >
            Connect
          </Button>
        </div>
      ) : null}
      <p className="text-sm text-muted">
        {servers.length === 0 ? "No MCP server is connected." : "Off keeps a server out of new sessions."}
      </p>
      <div className="settings-list">
        {servers.map(([id, spec]) => (
          <ConnectionRow
            key={id}
            id={id}
            spec={spec}
            mcp
            disabled={!ready}
            onPatchEnabled={(connectionId, enabled) =>
              run(() => dial.control.connections.patch({ connectionId, enabled }))
            }
            onLogout={(connectionId) => run(() => dial.control.connections.logout({ connectionId }))}
            onDelete={(connectionId) => run(() => dial.control.connections.delete({ connectionId }))}
            onReconnect={reconnect}
          />
        ))}
      </div>
    </>
  );
});
