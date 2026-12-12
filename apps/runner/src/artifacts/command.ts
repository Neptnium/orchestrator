import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ask } from '../tools/tool-client.js';
import {
  ARTIFACT_TOOL_NAME,
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  TOOL_EXIT_USAGE,
  TOOL_PROTOCOL_VERSION,
} from '../tools/tool-protocol.js';

// Three ten-minute attempts plus time to prepare the file and record its event.
// The tool bundle relies only on Node built-ins.
const ARTIFACT_COMMAND_WAIT_MS = 31 * 60_000;

const USAGE = `Usage: ${ARTIFACT_TOOL_NAME} [--] <path>

Save one workspace file as a downloadable session artifact. Use an absolute
path or a path relative to the current directory. Quote paths containing
spaces and put -- before a path starting with -. The file must be a regular
file inside this session's workspace and at most 100 MiB. The server allows
up to 100 artifacts per session. A successful command prints the saved
artifact's ID. Exit codes: 0 saved, 1 failed, 2 wrong usage.

Example: ${ARTIFACT_TOOL_NAME} "reports/daily summary.md"
`;

/**
 * Relays one workspace path to the runner for upload.
 *
 * @param args - Arguments after the tool name.
 * @returns The command's exit code.
 */
export async function saveArtifact(args: string[]): Promise<number> {
  let path: string;
  try {
    const { values, positionals } = parseArgs({
      args,
      options: { help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    });
    if (values.help === true) {
      process.stdout.write(USAGE);
      return 0;
    }
    if (positionals.length !== 1 || !positionals[0]) {
      process.stderr.write(USAGE);
      return TOOL_EXIT_USAGE;
    }
    path = resolve(positionals[0]);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    return TOOL_EXIT_USAGE;
  }
  const socketPath = process.env[RUNNER_SOCKET_ENV];
  const sessionId = process.env[SESSION_ID_ENV];
  if (!socketPath || !sessionId) {
    process.stderr.write(`${ARTIFACT_TOOL_NAME}: run this command inside an attached session.\n`);
    return TOOL_EXIT_USAGE;
  }
  try {
    const answer = await ask(
      socketPath,
      { v: TOOL_PROTOCOL_VERSION, tool: 'artifact', sessionId, path },
      { firstMs: ARTIFACT_COMMAND_WAIT_MS },
    );
    process.stdout.write(answer.stdout);
    process.stderr.write(answer.stderr);
    return answer.exitCode;
  } catch {
    process.stderr.write(
      `${ARTIFACT_TOOL_NAME}: the runner did not confirm the upload. Check the session's Artifacts before trying again.\n`,
    );
    return 1;
  }
}
