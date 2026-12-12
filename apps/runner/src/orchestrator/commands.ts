import { randomUUID } from 'node:crypto';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import type { OrchestratorToolOp, OrchestratorToolResult } from '@app/protocol';
import { ask } from '../tools/tool-client.js';
import {
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
  type ToolResponse,
} from '../tools/tool-protocol.js';

const commands = {
  list_workers: { flags: '[--include-archived]', strings: [], boolean: 'include-archived' },
  create_worker: {
    flags:
      '--title <title> --prompt <text> [--name <name>] [--driver <driver>] [--model <model>] [--effort <effort>] [--approval-mode <mode>]',
    strings: ['title', 'prompt', 'name', 'driver', 'model', 'effort', 'approval-mode'],
  },
  message_worker: { flags: '--worker <session-id> --text <text>', strings: ['worker', 'text'] },
  stop_worker: { flags: '--worker <session-id>', strings: ['worker'] },
  read_worker_output: {
    flags: '--worker <session-id> [--max-chars <1-50000>]',
    strings: ['worker', 'max-chars'],
  },
} satisfies Record<OrchestratorToolOp, { flags: string; strings: string[]; boolean?: string }>;

/** Sandbox command names, also the operations on the runner connection. */
export const orchestratorCommands = Object.keys(commands) as OrchestratorToolOp[];

/**
 * Formats the protocol result for the CLI, including the ID to use on an uncertain retry.
 * @param requestId - The tool call's idempotency key.
 * @param result - The structured result from the server or runner.
 * @returns JSON on stdout for success and on stderr for errors.
 */
export function commandAnswer(requestId: string, result: OrchestratorToolResult): ToolResponse {
  const line = `${JSON.stringify({ requestId, ...result })}\n`;
  return result.status === 'ok'
    ? { exitCode: 0, stdout: line, stderr: '' }
    : {
        exitCode: result.error.code === 'invalid_request' ? TOOL_EXIT_USAGE : 1,
        stdout: '',
        stderr: line,
      };
}

/**
 * Runs one orchestrator CLI command over the shared tool socket.
 * @param op - Which command was invoked.
 * @param args - Command arguments, without its name.
 * @returns The exit status.
 */
export async function runOrchestratorCommand(
  op: OrchestratorToolOp,
  args: string[],
): Promise<number> {
  const command = commands[op];
  const usage = `Usage: ${op} ${command.flags} [--request-id <uuid>]

Pass the same --request-id and arguments to retry a call whose outcome is unknown.
If omitted, the command generates an ID and includes it in the JSON result or error.
${op === 'read_worker_output' ? 'The default is 12000 characters.\n' : ''}Exit codes: 0 success, 1 refused or unavailable, 2 invalid request or usage.
`;
  let requestId: string = randomUUID();
  try {
    const options: ParseArgsConfig['options'] = {
      ...Object.fromEntries(command.strings.map((name) => [name, { type: 'string' as const }])),
      ...('boolean' in command ? { [command.boolean]: { type: 'boolean' as const } } : {}),
      'request-id': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    };
    const { values } = parseArgs({
      args,
      options,
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
    requestId = typeof values['request-id'] === 'string' ? values['request-id'] : requestId;
    const socketPath = process.env[RUNNER_SOCKET_ENV];
    const sessionId = process.env[SESSION_ID_ENV];
    if (!socketPath || !sessionId) {
      process.stderr.write('Run this command inside an attached orchestrator sandbox.\n');
      return TOOL_EXIT_USAGE;
    }
    const option = (name: string): string | null => {
      const value = values[name];
      return typeof value === 'string' ? value : null;
    };
    const request = (() => {
      switch (op) {
        case 'list_workers':
          return { op, includeArchived: values['include-archived'] === true };
        case 'create_worker':
          return {
            op,
            title: option('title'),
            name: option('name'),
            prompt: option('prompt'),
            driver: option('driver'),
            model: option('model'),
            effort: option('effort'),
            approvalMode: option('approval-mode'),
          };
        case 'message_worker':
          return { op, workerSessionId: option('worker'), text: option('text') };
        case 'stop_worker':
          return { op, workerSessionId: option('worker') };
        case 'read_worker_output': {
          const limit = option('max-chars');
          return {
            op,
            workerSessionId: option('worker'),
            ...(limit === null ? {} : { maxChars: /^\d+$/.test(limit) ? Number(limit) : null }),
          };
        }
      }
    })();
    const answer = await ask(
      socketPath,
      { v: TOOL_PROTOCOL_VERSION, tool: 'orchestrator', sessionId, requestId, request },
      { firstMs: 40_000, afterProgressMs: null },
    ).catch(() =>
      commandAnswer(requestId, {
        status: 'error',
        error: {
          code: 'server_unavailable',
          message:
            'The runner socket closed or timed out. Retry with the same request ID and arguments.',
        },
      }),
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch {
    process.stderr.write(usage);
    return TOOL_EXIT_USAGE;
  }
}
