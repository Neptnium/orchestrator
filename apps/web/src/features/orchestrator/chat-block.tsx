import type { ChatBlock, ChatPromptProps } from '../../shell/extensions';
import { OrchestratorMessage } from './OrchestratorMessage';
import { spawnRows } from './spawned-agents';
import { SpawnedAgents } from './SpawnedAgents';
import { useOrchestratorToolLabel } from './use-tool-label';
import { WorkerWaitingLine } from './WorkerWaitingLine';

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
  promptSources: ['orchestrator', 'worker_waiting'],
  Prompt: OrchestratorPrompt,
  rows: spawnRows,
  Row: SpawnedAgents,
  useToolLabel: useOrchestratorToolLabel,
};
