/**
 * Entry point of the runner's tools (`node /opt/runner/tools.mjs <tool>`),
 * small programs that agents and git run inside the sandbox and that relay
 * one request to the runner over its tool socket:
 *
 * - `git-credential --socket <path> --session <id> <get|store|erase>`: git's
 *   credential helper (set in the clone's configuration by the runner). It
 *   prints what the runner answers and never fails: without an answer, git
 *   goes on without a credential.
 * - `pr --title <title> [--body <text> | --body-file <path|->] [--draft]`:
 *   asks the server, through the runner, to open the session's pull request
 *   (`orch-pr` on the agent's `PATH`), and prints the outcome.
 *
 * Only Node built-ins: the bundle stays small and starts fast.
 *
 * @packageDocumentation
 */
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { parseArgs } from 'node:util';
import {
  MAX_CREDENTIAL_INPUT_BYTES,
  PULL_REQUEST_TOOL_NAME,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
  type ToolRequest,
  type ToolResponse,
} from './tool-protocol.js';

/** How long the credential helper waits for the runner (its own wait is 30 s). */
const CREDENTIAL_WAIT_MS = 40_000;

/** How long the pull request tool waits for the runner (its own wait is 60 s). */
const PULL_REQUEST_WAIT_MS = 75_000;

const PR_USAGE = `Usage: ${PULL_REQUEST_TOOL_NAME} --title <title> [--body <text> | --body-file <path|->] [--draft]

Asks for the pull request of this session's branch: the server opens it from
the session's branch to the project's default branch (or links the one that
is already open) and this command prints the outcome. Commit and push the
branch first (git push). Exit codes: 0 opened or linked, 1 refused,
2 wrong usage, 3 no answer yet (the request stays open).
`;

/**
 * Sends one request to the runner and reads its answer.
 *
 * @param socketPath - The runner's tool socket.
 * @param request - The request.
 * @param waitMs - How long to wait for the answer.
 * @returns The answer.
 * @throws Error when the runner cannot be reached or does not answer in time.
 */
function ask(socketPath: string, request: ToolRequest, waitMs: number): Promise<ToolResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('the runner did not answer in time'));
    }, waitMs);
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: Buffer) => chunks.push(chunk));
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.on('end', () => {
      clearTimeout(timer);
      try {
        const answer = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ToolResponse;
        if (typeof answer.exitCode !== 'number') throw new Error('invalid answer');
        resolve(answer);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

/**
 * Reads standard input to its end, up to a limit.
 *
 * @param limit - Most bytes kept.
 * @returns The text read.
 */
async function readStdin(limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = chunk as Buffer;
    if (size < limit) chunks.push(buffer.subarray(0, limit - size));
    size += buffer.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Git's credential helper. Prints the runner's answer; any failure prints
 * nothing on standard output, so git goes on without a credential.
 *
 * @param args - Arguments after `git-credential`.
 * @returns The exit code (always 0).
 */
async function gitCredential(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { socket: { type: 'string' }, session: { type: 'string' } },
    allowPositionals: true,
    strict: false,
  });
  const action = positionals.at(-1) ?? '';
  const socketPath = typeof values.socket === 'string' ? values.socket : '';
  const sessionId = typeof values.session === 'string' ? values.session : '';
  const input = await readStdin(MAX_CREDENTIAL_INPUT_BYTES);
  if (socketPath === '' || sessionId === '' || !['get', 'store', 'erase'].includes(action)) {
    return 0;
  }
  try {
    const answer = await ask(
      socketPath,
      { v: TOOL_PROTOCOL_VERSION, tool: 'git-credential', sessionId, action, input },
      CREDENTIAL_WAIT_MS,
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
  } catch (error) {
    process.stderr.write(
      `credential helper: no answer from the runner (${error instanceof Error ? error.message : String(error)})\n`,
    );
  }
  return 0;
}

/**
 * The pull request command.
 *
 * @param args - Arguments after `pr`.
 * @returns The exit code the runner chose, or {@link TOOL_EXIT_USAGE}.
 */
async function pullRequest(args: string[]): Promise<number> {
  let values: {
    title?: string;
    body?: string;
    'body-file'?: string;
    draft?: boolean;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        title: { type: 'string', short: 't' },
        body: { type: 'string', short: 'b' },
        'body-file': { type: 'string', short: 'F' },
        draft: { type: 'boolean', short: 'd' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n\n${PR_USAGE}`,
    );
    return TOOL_EXIT_USAGE;
  }
  if (values.help === true) {
    process.stdout.write(PR_USAGE);
    return 0;
  }
  if (
    values.title === undefined ||
    (values.body !== undefined && values['body-file'] !== undefined)
  ) {
    process.stderr.write(PR_USAGE);
    return TOOL_EXIT_USAGE;
  }
  const socketPath = process.env[RUNNER_SOCKET_ENV] ?? '';
  const sessionId = process.env[SESSION_ID_ENV] ?? '';
  if (socketPath === '' || sessionId === '') {
    process.stderr.write(
      `${PULL_REQUEST_TOOL_NAME}: not running in a session (${SESSION_ID_ENV} and ${RUNNER_SOCKET_ENV} are not set)\n`,
    );
    return TOOL_EXIT_USAGE;
  }
  let body = values.body ?? '';
  const bodyFile = values['body-file'];
  if (bodyFile !== undefined) {
    try {
      body = bodyFile === '-' ? await readStdin(1024 * 1024) : await readFile(bodyFile, 'utf8');
    } catch (error) {
      process.stderr.write(
        `${PULL_REQUEST_TOOL_NAME}: cannot read ${bodyFile}: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return TOOL_EXIT_USAGE;
    }
  }
  try {
    const answer = await ask(
      socketPath,
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'pull-request',
        sessionId,
        title: values.title,
        body,
        draft: values.draft === true,
      },
      PULL_REQUEST_WAIT_MS,
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch (error) {
    process.stderr.write(
      `${PULL_REQUEST_TOOL_NAME}: no answer from the runner (${error instanceof Error ? error.message : String(error)})\n`,
    );
    return 1;
  }
}

const [tool = '', ...rest] = process.argv.slice(2);
let exitCode: number;
switch (tool) {
  case 'git-credential':
    exitCode = await gitCredential(rest);
    break;
  case 'pr':
    exitCode = await pullRequest(rest);
    break;
  default:
    process.stderr.write('Usage: tools.mjs git-credential|pr …\n');
    exitCode = TOOL_EXIT_USAGE;
}
process.exitCode = exitCode;
