import { useId, useState } from "react";
import { RegistrySearchBlock as RegistrySearch, Switch, type ConnectInitialFlow } from "@inhuman.tools/harness-ui";
import { Button } from "@inhuman.tools/harness-ui/primitives/button";
import { Checkbox } from "@inhuman.tools/harness-ui/primitives/checkbox";
import { TextField } from "@inhuman.tools/harness-ui/primitives/text-field";
import { observer } from "mobx-react-lite";

import {
  asText,
  ConnectionRow,
  Group,
  isMcp,
  isRecord,
  listedConnections,
  Notice,
  openProject,
  report,
  Success,
  useConnectionRun,
  type Conn,
} from "./shared.js";
import { ConnectStep } from "../connect-step.js";

function readLiveToolNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim() !== "") {
      names.push(item.trim());
    } else if (isRecord(item)) {
      const name = asText(item.serverToolName).trim() || asText(item.name).trim();
      if (name !== "") names.push(name);
    }
  }
  return names;
}

function readExcludedTools(configuration: { readonly [key: string]: unknown } | undefined): Set<string> {
  const raw = configuration?.tools;
  if (!Array.isArray(raw)) return new Set();
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item === "string" && item.trim().startsWith("!")) {
      const tool = item.trim().slice(1).trim();
      if (tool !== "") out.add(tool);
    }
  }
  return out;
}

const McpServerCard = observer(function McpServerCardView({
  id,
  spec,
  projectPath,
  disabled,
  onPatchEnabled,
  onPatchProject,
  onPatchExcludedTools,
  onLogout,
  onDelete,
  onReconnect,
}: {
  readonly id: string;
  readonly spec: Conn;
  readonly projectPath: string | null;
  readonly disabled: boolean;
  readonly onPatchEnabled: (id: string, enabled: boolean) => Promise<string>;
  readonly onPatchProject: (id: string, project: string) => Promise<string>;
  readonly onPatchExcludedTools: (id: string, excluded: readonly string[]) => Promise<string>;
  readonly onLogout: (id: string) => Promise<string>;
  readonly onDelete: (id: string) => Promise<string>;
  readonly onReconnect: (id: string, name: string) => Promise<void>;
}) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const tools = readLiveToolNames(spec.live?.tools);
  const excluded = readExcludedTools(spec.configuration);
  const pinnedProject = asText(spec.configuration?.project).trim();
  const isPinnedHere = projectPath != null && pinnedProject === projectPath;
  const enabledToolCount = tools.filter((name) => !excluded.has(name)).length;

  return (
    <ConnectionRow
      id={id}
      spec={spec}
      mcp
      showFacts
      disabled={disabled}
      onPatchEnabled={onPatchEnabled}
      onLogout={onLogout}
      onDelete={onDelete}
      onReconnect={onReconnect}
      extraActions={
        tools.length > 0 ? (
          <Button
            variant="ghost"
            aria-expanded={toolsOpen}
            disabled={disabled}
            onClick={() => setToolsOpen((prev) => !prev)}
          >
            {`Tools (${enabledToolCount}/${tools.length})`}
          </Button>
        ) : null
      }
      extraBody={
        <>
          {projectPath != null ? (
            <div className="flex items-center justify-between gap-2 text-xs text-muted">
              <span>
                {isPinnedHere
                  ? "Pinned to this project (available to project & session bots)"
                  : pinnedProject !== ""
                    ? `Pinned to ${pinnedProject}`
                    : "Global server (available across all projects)"}
              </span>
              <Switch
                isSelected={isPinnedHere}
                isDisabled={disabled}
                aria-label={`Pin ${spec.name ?? id} to this project`}
                onChange={(next) => void onPatchProject(id, next ? projectPath : "")}
              >
                Pin to project
              </Switch>
            </div>
          ) : null}
          {toolsOpen && tools.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-line pt-2">
              <p className="text-xs text-muted">Uncheck tools to hide them from the model.</p>
              <div className="flex flex-wrap gap-3">
                {tools.map((tool) => {
                  const allowed = !excluded.has(tool);
                  return (
                    <Checkbox
                      key={tool}
                      isSelected={allowed}
                      isDisabled={disabled}
                      onChange={(nextAllowed) => {
                        const next = new Set(excluded);
                        if (nextAllowed) next.delete(tool);
                        else next.add(tool);
                        void onPatchExcludedTools(id, [...next]);
                      }}
                    >
                      <span className="mono text-xs">{tool}</span>
                    </Checkbox>
                  );
                })}
              </div>
            </div>
          ) : null}
        </>
      }
    />
  );
});

/** MCP server connections, tool filters, project pinning, and official-registry search view. */
export const McpServers = observer(function McpView() {
  const noticeId = useId();
  const { dial, ready, flowPort, notice, setNotice, success, run, reconnect, flow } = useConnectionRun();
  const projectPath = openProject(dial);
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
      <Group
        title="Add server"
        intro="Find an integration in the official MCP registry, or connect any remote HTTP endpoint or local stdio command."
      >
        <RegistrySearch
          noticeId={notice === "" ? undefined : noticeId}
          searchMcp={ready ? (input) => dial.control.registries.searchMcp(input) : null}
          rows={servers}
          disabled={!ready || adopting}
          onNotice={setNotice}
          onAdopt={(hit) => adopt({ name: hit.title, input: hit.install }, false)}
        />
        <div className="settings-actions">
          <Button
            variant="secondary"
            disabled={!ready}
            aria-expanded={adding}
            onClick={() => setAdding((open) => !open)}
          >
            Connect custom URL or command
          </Button>
        </div>
        {adding ? (
          <div className="settings-row">
            <TextField
              label="URL or command"
              value={endpoint}
              inputClassName="mono"
              aria-describedby={notice === "" ? undefined : noticeId}
              placeholder="https://… or npx @scope/server"
              spellCheck={false}
              onChange={setEndpoint}
            />
            <div className="settings-actions">
              <Button
                variant="default"
                disabled={adopting || endpoint.trim() === ""}
                onClick={() => adopt({ input: endpoint.trim() }, true)}
              >
                Connect
              </Button>
              <Button variant="ghost" onClick={() => setAdding(false)}>
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
      </Group>

      <Group
        title="Connected servers"
        intro={
          servers.length === 0
            ? "No MCP server is connected."
            : "Off keeps a server out of new sessions. Pin a server to this project to grant it to project-scoped bots."
        }
      >
        <div className="settings-list">
          {servers.map(([id, spec]) => (
            <McpServerCard
              key={id}
              id={id}
              spec={spec}
              projectPath={projectPath}
              disabled={!ready}
              onPatchEnabled={(connectionId, enabled) =>
                run(() => dial.control.connections.patch({ connectionId, enabled }))
              }
              onPatchProject={(connectionId, project) =>
                run(() => dial.control.connections.patch({ connectionId, settings: { project } }))
              }
              onPatchExcludedTools={(connectionId, excludedTools) =>
                run(() => dial.control.connections.patch({ connectionId, excludedTools: [...excludedTools] }))
              }
              onLogout={(connectionId) => run(() => dial.control.connections.logout({ connectionId }))}
              onDelete={(connectionId) => run(() => dial.control.connections.delete({ connectionId }))}
              onReconnect={reconnect}
            />
          ))}
        </div>
      </Group>
    </>
  );
});
