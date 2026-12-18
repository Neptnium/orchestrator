import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  WORKER_REPORT_COMMAND,
  WorkerReportPayloadSchema,
  WorkerReportStateSchema,
} from '@app/protocol';
import { ask } from './tool-client.js';
import {
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
} from './tool-protocol.js';

const usage = `Usage: ${WORKER_REPORT_COMMAND} <${WorkerReportStateSchema.options.join('|')}> [--note <text>] [--pr <url>]
       ${WORKER_REPORT_COMMAND} --waiting [--for <duration>] [--note <text>]

Use checkpoint for meaningful progress, blocked or needs_input when a decision
is needed, stuck when work cannot proceed, and done when validation is complete.
Use waiting while an expected event is pending. A wait can be 1m to 24h.
Notes can contain up to 1000 characters. Use --id <uuid> to retry the same report.
`;

const durationUnits = { h: 3_600_000, m: 60_000, s: 1000 } as const;

function durationInMs(value: string): number {
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)([hms])/g)];
  if (parts.length === 0 || parts.map(([part]) => part).join('') !== value) return NaN;
  return parts.reduce(
    (total, [, amount, unit]) =>
      total + Number(amount) * durationUnits[unit as keyof typeof durationUnits],
    0,
  );
}

/** Records a coordination report through the sandbox's tool socket.
 * @param args - Command arguments, without the executable name.
 * @returns The runner's exit code, or a usage or connection error code.
 */
export async function runWorkerReport(args: string[]): Promise<number> {
  const report = parseReport(args);
  if (typeof report === 'number') return report;
  const socketPath = process.env[RUNNER_SOCKET_ENV];
  const sessionId = process.env[SESSION_ID_ENV];
  if (!socketPath || !sessionId) {
    process.stderr.write(`${WORKER_REPORT_COMMAND}: no worker session is available\n`);
    return TOOL_EXIT_USAGE;
  }
  try {
    const answer = await ask(
      socketPath,
      { v: TOOL_PROTOCOL_VERSION, tool: 'report', sessionId, report },
      { firstMs: 30_000 },
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch (error) {
    process.stderr.write(
      `${WORKER_REPORT_COMMAND}: ${error instanceof Error ? error.message : String(error)}. Retry with --id ${report.id}\n`,
    );
    return 1;
  }
}

function parseReport(args: string[]) {
  try {
    const { values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        note: { type: 'string' },
        pr: { type: 'string' },
        waiting: { type: 'boolean' },
        for: { type: 'string' },
        id: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
    if (values.help === true) {
      process.stdout.write(usage);
      return 0;
    }
    if (positionals.length !== (values.waiting === true ? 0 : 1)) {
      throw new Error('Specify one report state or --waiting');
    }
    const result = WorkerReportPayloadSchema.safeParse({
      id: values.id ?? randomUUID(),
      state: values.waiting === true ? 'waiting' : positionals[0],
      note: values.note,
      prUrl: values.pr,
      waitingForMs: values.for === undefined ? undefined : durationInMs(values.for),
    });
    if (!result.success) {
      throw new Error(result.error.issues.map((issue) => issue.message).join('\n'));
    }
    return result.data;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
    return TOOL_EXIT_USAGE;
  }
}
