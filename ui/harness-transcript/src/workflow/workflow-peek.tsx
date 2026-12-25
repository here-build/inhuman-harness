import { useMemo } from "react";
import { CallJob, type ProgrammaticJob } from "@inhuman.tools/harness-model";
import { isWorkflowLeafMeta } from "@inhuman.tools/harness-model/session";
import { useVoice } from "@inhuman.tools/harness-ui";
import { observer } from "mobx-react-lite";

import { jobCells } from "./cell.js";
import { useWorkflowGraph } from "./use-workflow-graph.js";
import { WorkflowGraph } from "./workflow-graph.js";
import { useTranscriptHost } from "../context.js";
import { glanceOf } from "../session-beats.js";
import { agentCell, type AgentCell } from "../tape-read.js";

export interface WorkflowGraphBodyProps {
  readonly program: ProgrammaticJob;
  readonly sessionId: string;
  readonly onPickAgent: (cell: AgentCell) => void;
}

/** Lazily loaded workflow graph body rendered inside {@link WorkflowPeek}. */
export const WorkflowGraphBody = observer(function WorkflowGraphBodyView({
  program,
  sessionId,
  onPickAgent,
}: WorkflowGraphBodyProps) {
  const host = useTranscriptHost();
  const voice = useVoice();
  const { graph, done } = useWorkflowGraph(sessionId, program);
  const cells = useMemo(
    () =>
      graph === null
        ? undefined
        : jobCells(
            graph,
            () => program.toolCalls,
            (id) => glanceOf(host, id),
          ),
    [graph, program, host],
  );

  if (graph === null) {
    return (
      <p className="transcript-empty transcript-column" role="status">
        {done ? voice.transcript.workflowMissingNotice : voice.transcript.workflowOpeningNotice}
      </p>
    );
  }

  return (
    <WorkflowGraph
      graph={graph}
      {...(cells === undefined ? {} : { cells })}
      onPick={(leaf) => {
        const jobId = isWorkflowLeafMeta(leaf.meta) ? leaf.meta.jobId : undefined;
        const job = program.toolCalls.find((inner) => inner.uuid === jobId);
        if (job instanceof CallJob && job.workerSessionId.trim() !== "") onPickAgent(agentCell(job));
      }}
    />
  );
});
