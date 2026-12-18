import { WorkerReportPromptRowSchema, WorkerReportSchema } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import type { ChatBlock, ChatPromptProps } from '../../shell/extensions';
import { WorkerReportDetails, workerReportEvents } from '../session/panels/info/WorkerReport';
import { OrchestratorMessage } from './OrchestratorMessage';
import { spawnRows } from './spawned-agents';
import { SpawnedAgents } from './SpawnedAgents';
import { useOrchestratorToolLabel } from './use-tool-label';
import { WorkerWaitingLine } from './WorkerWaitingLine';

function reportPromptLine(line: string) {
  try {
    const parsed = WorkerReportPromptRowSchema.safeParse(JSON.parse(line));
    return parsed.success ? [parsed.data] : [];
  } catch {
    return [];
  }
}

function WorkerReportPrompt({ text }: { text: string }) {
  const rows = text.split('\n').flatMap(reportPromptLine);
  return (
    <details className="min-w-0 text-secondary text-ink-2">
      <summary className="min-h-8 rounded-control px-2 py-1 font-medium mobile:min-h-10">
        Worker reports
      </summary>
      {rows.length === 0 ? (
        <p className="m-0 whitespace-pre-wrap px-2 [overflow-wrap:anywhere]">{text}</p>
      ) : (
        <ul className="m-0 list-none divide-y divide-line px-2">
          {rows.map(({ sessionId, title, ...report }) => (
            <li key={`${sessionId}:${report.id}`} className="py-2">
              <Link
                to="/sessions/$sessionId"
                params={{ sessionId }}
                className="inline-flex items-center text-ink hover:underline [overflow-wrap:anywhere] mobile:min-h-10"
              >
                {title}
              </Link>
              <WorkerReportDetails report={report} full />
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/**
 * A prompt the orchestrator's views draw: its message in a worker's chat,
 * or the line saying a worker waits in its own chat.
 *
 * @param props - The prompt.
 * @returns The block, or nothing for another source.
 */
function OrchestratorPrompt({ text, source, ts, MessageText }: ChatPromptProps) {
  switch (source.kind) {
    case 'orchestrator':
      return <OrchestratorMessage text={text} source={source} ts={ts} MessageText={MessageText} />;
    case 'worker_waiting':
      return <WorkerWaitingLine source={source} ts={ts} />;
    case 'worker_report':
      return <WorkerReportPrompt text={text} />;
    default:
      return null;
  }
}

/**
 * What the orchestrator adds to session chats (docs/protocol.md "In the
 * timelines"): "Spawned N agents" from `worker.spawned`, the prompts whose
 * source is the orchestrator or a waiting worker, and the labels of its
 * tool calls.
 */
export const orchestratorChatBlock: ChatBlock = {
  id: 'orchestrator',
  promptSources: ['orchestrator', 'worker_waiting', 'worker_report'],
  Prompt: OrchestratorPrompt,
  rows: spawnRows,
  Row: SpawnedAgents,
  useToolLabel: useOrchestratorToolLabel,
};

/** Renders each newly filed worker report at its place in the worker's chat. */
export const workerReportChatBlock: ChatBlock = {
  id: 'worker-reports',
  rows: (events) =>
    workerReportEvents(events).map((event) => ({
      key: `worker-report:${event.payload.id}`,
      seq: event.seq,
      ts: event.ts,
      turnId: null,
      data: { ...event.payload, createdAt: event.ts },
    })),
  Row: ({ row }) => {
    const report = WorkerReportSchema.safeParse(row.data);
    return report.success ? <WorkerReportDetails report={report.data} full /> : null;
  },
};
