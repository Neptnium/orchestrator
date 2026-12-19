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
 * - `submit-review --file <path|->`: submits the review of a review turn
 *   (`submit_review` on the agent's `PATH`, see `submit-review.ts`).
 * - `report <state> [--note <text>] [--pr <url>]`: records worker progress
 *   (`orch-report` on the agent's `PATH`).
 * - `artifact [--] <path>`: saves a workspace file as a session artifact
 *   (`orch-artifact` on the agent's `PATH`).
 * - `memory search|list|add …`: searches and adds to the project's memory
 *   (`orch-memory` on the agent's `PATH`, see `memory.ts`).
 * - `context list|read|search …`: reads the organization's context documents
 *   (`orch-context` on the agent's `PATH`, see `context.ts`).
 *
 * Git's helper starts with Node built-ins. The GitHub and GitLab wrappers
 * load their protocol code when requested.
 *
 * @packageDocumentation
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { saveArtifact } from '../artifacts/command.js';
import {
  MAX_CREDENTIAL_INPUT_BYTES,
  PULL_REQUEST_ANSWER_WAIT_MS,
  PULL_REQUEST_RECORD_WAIT_MS,
  PULL_REQUEST_TOOL_NAME,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
} from './tool-protocol.js';
import { submitReview } from './submit-review.js';
import { ask, readStdin } from './tool-client.js';
import { runOrchestratorCommand, WORKER_COMMAND_NAME } from '../orchestrator/commands.js';

/** How long the credential helper waits for the runner (its own wait is 30 s). */
const CREDENTIAL_WAIT_MS = 40_000;

const PR_USAGE = `Usage: ${PULL_REQUEST_TOOL_NAME} --title <title> [--body <text> | --body-file <path|->] [--draft]

Asks for the pull request of this session's branch: the server opens it from
the session's branch to the project's default branch (or links the one that
is already open) and this command prints the outcome. Commit and push the
branch first (git push). Exit codes: 0 opened or linked, 1 refused,
2 wrong usage, 3 no answer yet (the request stays open).
`;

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
    options: {
      socket: { type: 'string' },
      session: { type: 'string' },
      repository: { type: 'string' },
    },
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
      {
        v: TOOL_PROTOCOL_VERSION,
        tool: 'git-credential',
        sessionId,
        action,
        input,
        ...(typeof values.repository === 'string' ? { repositoryId: values.repository } : {}),
      },
      { firstMs: CREDENTIAL_WAIT_MS },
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
      { firstMs: PULL_REQUEST_RECORD_WAIT_MS, afterProgressMs: PULL_REQUEST_ANSWER_WAIT_MS },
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
  case 'gh':
  case 'glab':
    exitCode = await (await import('./provider-cli.js')).runProviderCli(tool, rest);
    break;
  case 'git-credential':
    exitCode = await gitCredential(rest);
    break;
  case 'pr':
    exitCode = await pullRequest(rest);
    break;
  case 'submit-review':
    exitCode = await submitReview(rest);
    break;
  case 'merge':
    exitCode = await (await import('./merge.js')).merge(rest);
    break;
  case 'report':
    exitCode = await (await import('./report.js')).runWorkerReport(rest);
    break;
  case 'artifact':
    exitCode = await saveArtifact(rest);
    break;
  case 'memory':
    exitCode = await (await import('./memory.js')).runMemoryCommand(rest);
    break;
  case 'context':
    exitCode = await (await import('./context.js')).runContextCommand(rest);
    break;
  case WORKER_COMMAND_NAME:
    exitCode = await runOrchestratorCommand(rest);
    break;
  default:
    process.stderr.write(
      `Usage: tools.mjs git-credential|pr|submit-review|merge|report|artifact|memory|context|${WORKER_COMMAND_NAME} …
`,
    );
    exitCode = TOOL_EXIT_USAGE;
}
process.exitCode = exitCode;
