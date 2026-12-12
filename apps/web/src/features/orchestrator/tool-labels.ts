import { ORCHESTRATOR_TOOL_OPS, type OrchestratorToolOp } from '@app/protocol';
import type { ChatToolCall } from '../../shell/extensions';

/*
 * Collapsed lines of the orchestrator's own tool calls ("Created worker
 * …", "Messaged speed-trap"). An agent reports them as `other` tools whose
 * title is the tool's raw name (`mcp__<server>__create_worker`, or
 * `<server>: create_worker`), which the generic rule would show as is.
 * Pure, so the rules are unit tested apart from the view.
 */

/** What separates a tool's name from its server in the titles agents report. */
const SEPARATORS = ['__', ': ', '.'] as const;

/**
 * Tells which orchestrator tool a call is, from its title or name: the
 * tool's own name (`create_worker`, the protocol's `op`), alone or after a
 * server prefix (`mcp__orchestrator__create_worker`,
 * `orchestrator: create_worker`, `orchestrator.create_worker`).
 *
 * @param call - The call's name and title.
 * @returns The tool, or null for any other call.
 */
export function orchestratorToolOp(
  call: Pick<ChatToolCall, 'name' | 'title'>,
): OrchestratorToolOp | null {
  for (const candidate of [call.title, call.name]) {
    const text = candidate.trim();
    for (const op of ORCHESTRATOR_TOOL_OPS) {
      if (text === op || SEPARATORS.some((separator) => text.endsWith(`${separator}${op}`))) {
        return op;
      }
    }
  }
  return null;
}

/**
 * Reads a string field of a tool input.
 *
 * @param input - The call's input, of any shape.
 * @param keys - Field names to try, in order.
 * @returns The first non-blank string, trimmed, or null.
 */
function field(input: unknown, keys: readonly string[]): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return null;
}

/**
 * The worker a call names (`message_worker`, `stop_worker`,
 * `read_worker_output`).
 *
 * @param input - The call's input.
 * @returns The worker session id, or null when the input names none.
 */
export function toolWorkerId(input: unknown): string | null {
  return field(input, ['workerSessionId', 'worker_session_id']);
}

/** Verb of each tool: while the call runs, then once it ended. */
const VERBS: Readonly<Record<OrchestratorToolOp, readonly [running: string, done: string]>> = {
  list_workers: ['Listing workers', 'Listed workers'],
  create_worker: ['Creating worker', 'Created worker'],
  message_worker: ['Messaging', 'Messaged'],
  stop_worker: ['Stopping', 'Stopped'],
  read_worker_output: ['Reading the output of', 'Read the output of'],
};

/**
 * The collapsed line of an orchestrator tool call: "Listed workers",
 * "Created worker OSINT easy : …", "Messaged speed-trap", "Stopped a
 * worker" (when the worker is unknown), "Reading the output of …" while it
 * runs.
 *
 * @param op - The tool.
 * @param call - The call's input and status.
 * @param workerTitle - Title of the worker the call names, when known.
 * @returns The label.
 */
export function orchestratorToolLabel(
  op: OrchestratorToolOp,
  call: Pick<ChatToolCall, 'input' | 'status'>,
  workerTitle: string | null,
): string {
  const [running, done] = VERBS[op];
  const verb = call.status === 'running' ? running : done;
  switch (op) {
    case 'list_workers':
      return verb;
    case 'create_worker': {
      const title = field(call.input, ['title', 'name']);
      return title === null ? verb.replace('worker', 'a worker') : `${verb} ${title}`;
    }
    default:
      return `${verb} ${workerTitle ?? 'a worker'}`;
  }
}
