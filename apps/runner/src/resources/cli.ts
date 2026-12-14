import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import type { ResourceRequestInput } from '@app/protocol';
import { ask } from '../tools/tool-client.js';
import {
  RESOURCE_TOOL_WAIT_MS,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
} from '../tools/tool-protocol.js';

/** Help printed by the command and shared with the agent on startup. */
export const RESOURCE_TOOL_HELP = `orch-resources: view or request sandbox CPU and memory limits.

  orch-resources status
  orch-resources request --cpu <cores> --memory <size> [--reason "<reason>"]

Use absolute totals, for example --cpu 4 --memory 8GiB. CPU supports up to
three decimal places. Memory accepts bytes or KiB, MiB, GiB, KB, MB and GB.
Requests must meet the sandbox's starting allocation, with a minimum of
0.1 CPU cores and 64 MiB of memory. A request waits for the decision and
prints the outcome. Owner approval can take up to five minutes. Set a shell timeout of at least five minutes when
available, with extra time for the provider to apply the change. If the shell
times out, repeat the request with the same CPU and memory. This resumes an
in-flight request or reports matching limits that are already granted.
`;

const memoryUnits = {
  b: 1,
  kib: 1024,
  mib: 1024 ** 2,
  gib: 1024 ** 3,
  kb: 1000,
  mb: 1000 ** 2,
  gb: 1000 ** 3,
};

function readRequest(args: string[]): ResourceRequestInput {
  const { values, tokens } = parseArgs({
    args,
    options: { cpu: { type: 'string' }, memory: { type: 'string' }, reason: { type: 'string' } },
    tokens: true,
  });
  const cpu = values.cpu ?? '';
  const size = /^(\d+(?:\.\d+)?)\s*(b|kib|mib|gib|kb|mb|gb)?$/i.exec(values.memory ?? '');
  const units = (size?.[2]?.toLowerCase() ?? 'b') as keyof typeof memoryUnits;
  const memoryBytes = Number(size?.[1]) * memoryUnits[units];
  const reason = values.reason?.trim();
  if (
    new Set(tokens.map((token) => (token.kind === 'option' ? token.name : token.index))).size !==
      tokens.length ||
    !/^\d+(?:\.\d{1,3})?$/.test(cpu) ||
    Number(cpu) < 0.001 ||
    Number(cpu) > 1000 ||
    !Number.isSafeInteger(memoryBytes) ||
    memoryBytes <= 0 ||
    (reason !== undefined && (reason.length === 0 || reason.length > 500))
  ) {
    throw new Error('Use --cpu <cores> --memory <size> [--reason "<reason>"].');
  }
  return {
    id: randomUUID(),
    cpus: Number(cpu),
    memoryBytes,
    ...(reason === undefined ? {} : { reason }),
  };
}

/**
 * Parses the command and forwards one request over the local runner socket.
 * @param argv - Arguments after the executable name.
 * @param env - Runner socket and session environment.
 * @param io - Standard output and standard error writers.
 * @returns Zero on success, one on refusal, two on usage or transport error.
 */
export async function runResourceCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: (value: string) => void; stderr: (value: string) => void },
): Promise<number> {
  const [command, ...args] = argv;
  if (command === undefined || ['--help', '-h', 'help'].includes(command)) {
    io.stdout(RESOURCE_TOOL_HELP);
    return 0;
  }
  const sessionId = env[SESSION_ID_ENV];
  const path = env[RUNNER_SOCKET_ENV];
  try {
    let input: ResourceRequestInput | undefined;
    if (command === 'request') input = readRequest(args);
    else if (command !== 'status' || args.length !== 0)
      throw new Error('Use request or status. See --help.');
    if (!sessionId || !path) throw new Error('Run this command inside an attached session.');
    const reply = await ask(
      path,
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'resources',
        sessionId,
        input,
      },
      { firstMs: input === undefined ? 20_000 : RESOURCE_TOOL_WAIT_MS, maxReplyBytes: 16_384 },
    );
    if (reply.stdout !== '') io.stdout(reply.stdout);
    if (reply.stderr !== '') io.stderr(reply.stderr);
    return reply.exitCode;
  } catch (error) {
    io.stderr(`orch-resources: ${error instanceof Error ? error.message : String(error)}\n`);
    return TOOL_EXIT_USAGE;
  }
}
