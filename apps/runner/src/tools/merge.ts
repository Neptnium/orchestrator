import { parseArgs } from 'node:util';
import { ask } from './tool-client.js';
import {
  MERGE_TOOL_NAME,
  MERGE_TOOL_WAIT_MS,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
} from './tool-protocol.js';

/*
 * The merge command (`orch-merge` on the agent's `PATH`), client side: relays
 * the agent's merge to the runner, which asks the server. Node built-ins
 * only: the server, not this process, decides what the agent may do.
 */

const METHODS = ['squash', 'merge', 'rebase'] as const;

/** What `orch-merge --help` prints: the whole contract an agent needs. */
export const MERGE_USAGE = `Usage: ${MERGE_TOOL_NAME} [--method squash|merge|rebase] [--sha <head commit>]

Merges the pull request of this session, as the project's "Agent merges"
setting allows:
  - auto: the server merges when the pull request can merge (no conflict,
    checks passed, and the approvals to merge the project asks for, if any);
  - ask: the server records a merge request that a person approves or
    declines; you do not need to wait for it;
  - off: the merge is refused.

  --method  squash, merge or rebase; default: the project's default method
  --sha     the head commit you checked (git rev-parse HEAD after pushing);
            the server refuses to merge another one

Exit codes: 0 merged; 3 pending (a person decides); 1 refused (the message
says why: checks not passed, review required, head moved...); 2 wrong usage.
`;

/**
 * The merge command: `orch-merge [--method <m>] [--sha <sha>]`.
 *
 * @param args - Arguments after the tool's name.
 * @returns The exit code the runner chose, or `TOOL_EXIT_USAGE`.
 */
export async function merge(args: string[]): Promise<number> {
  let values: { method?: string; sha?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        method: { type: 'string', short: 'm' },
        sha: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n\n${MERGE_USAGE}`,
    );
    return TOOL_EXIT_USAGE;
  }
  if (values.help === true) {
    process.stdout.write(MERGE_USAGE);
    return 0;
  }
  const method = values.method;
  if (method !== undefined && !(METHODS as readonly string[]).includes(method)) {
    process.stderr.write(`${MERGE_TOOL_NAME}: unknown method ${method}\n\n${MERGE_USAGE}`);
    return TOOL_EXIT_USAGE;
  }
  const sha = values.sha?.trim().toLowerCase();
  if (sha !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) {
    process.stderr.write(`${MERGE_TOOL_NAME}: --sha must be a full commit id\n`);
    return TOOL_EXIT_USAGE;
  }
  const socketPath = process.env[RUNNER_SOCKET_ENV] ?? '';
  const sessionId = process.env[SESSION_ID_ENV] ?? '';
  if (socketPath === '' || sessionId === '') {
    process.stderr.write(
      `${MERGE_TOOL_NAME}: not running in a session (${SESSION_ID_ENV} and ${RUNNER_SOCKET_ENV} are not set)\n`,
    );
    return TOOL_EXIT_USAGE;
  }
  try {
    const answer = await ask(
      socketPath,
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'merge',
        sessionId,
        ...(method === undefined ? {} : { method: method as (typeof METHODS)[number] }),
        ...(sha === undefined ? {} : { expectedHeadSha: sha }),
      },
      { firstMs: MERGE_TOOL_WAIT_MS },
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch (error) {
    process.stderr.write(
      `${MERGE_TOOL_NAME}: no answer from the runner (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return 1;
  }
}
