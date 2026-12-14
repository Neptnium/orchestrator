import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GIT_NO_PROMPT_ENV } from '../git/git-command.js';
import { orchestratorCommands } from '../orchestrator/commands.js';
import { PULL_REQUEST_TOOL_NAME, RUNNER_SOCKET_ENV, SESSION_ID_ENV } from './tool-protocol.js';

/** Where the runner's tools are and how they reach the runner. */
export interface ToolPaths {
  /** Node executable that runs the tools. */
  nodePath: string;
  /** The tools' bundle (`tools.mjs`). */
  toolsPath: string;
  /** The runner's tool socket. */
  socketPath: string;
  /** Directory of the commands put on the agent's `PATH` (`orch-pr`). */
  binDir: string;
}

/**
 * Returns the default path of the tools' bundle: `tools.mjs` next to the
 * runner's bundle (`/opt/runner/tools.mjs` in the sandbox image).
 *
 * @returns The path.
 */
export function defaultToolsPath(): string {
  return fileURLToPath(new URL('tools.mjs', import.meta.url));
}

/**
 * Returns the tool paths of a runner.
 *
 * @param dataDir - Runner data directory.
 * @param overrides - Paths to use instead of the defaults (tests).
 * @returns `<dataDir>/runner/tools.sock`, `<dataDir>/runner/bin`, the
 *   running Node executable and {@link defaultToolsPath}, unless overridden.
 */
export function toolPaths(dataDir: string, overrides: Partial<ToolPaths> = {}): ToolPaths {
  return {
    nodePath: overrides.nodePath ?? process.execPath,
    toolsPath: overrides.toolsPath ?? defaultToolsPath(),
    socketPath: overrides.socketPath ?? join(dataDir, 'runner', 'tools.sock'),
    binDir: overrides.binDir ?? join(dataDir, 'runner', 'bin'),
  };
}

/**
 * Quotes a value for a POSIX shell.
 *
 * @param value - Any text.
 * @returns The value in single quotes, with its own single quotes escaped.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Returns the `credential.helper` value that runs the tools' credential
 * helper for a session.
 *
 * @remarks
 * Git runs a `!`-prefixed helper with the shell and appends the action
 * (`get`, `store` or `erase`). Paths are absolute, so the agent's `PATH`
 * does not matter. The command holds no secret.
 *
 * @param paths - Tool paths.
 * @param sessionId - Session id (a UUID).
 * @returns The helper command.
 */
export function credentialHelperCommand(paths: ToolPaths, sessionId: string): string {
  return (
    `!${shellQuote(paths.nodePath)} ${shellQuote(paths.toolsPath)} git-credential` +
    ` --socket ${shellQuote(paths.socketPath)} --session ${shellQuote(sessionId)}`
  );
}

/**
 * Writes a command of the runner's tools into the tools' `bin` directory:
 * a shell script that runs the tools' bundle with a subcommand.
 *
 * @param paths - Tool paths.
 * @param name - Command name on the agent's `PATH`.
 * @param subcommand - Subcommand of the tools' bundle it runs.
 * @returns Resolves once the script is in place (replaced atomically).
 * @throws Error when the directory or the file cannot be written.
 */
export async function installToolCommand(
  paths: ToolPaths,
  name: string,
  subcommand: string,
): Promise<void> {
  await mkdir(paths.binDir, { recursive: true });
  const target = join(paths.binDir, name);
  const temporary = `${target}.tmp`;
  await writeFile(
    temporary,
    `#!/bin/sh\nexec ${shellQuote(paths.nodePath)} ${shellQuote(paths.toolsPath)} ${subcommand} "$@"\n`,
  );
  await chmod(temporary, 0o755);
  await rename(temporary, target);
}

/**
 * Places the orchestrator commands in their own PATH directory.
 * @param paths - Tool paths.
 * @returns Resolves when all wrappers were installed.
 */
export async function installOrchestratorCommands(paths: ToolPaths): Promise<void> {
  const binDir = join(paths.binDir, 'orchestrator');
  await Promise.all(
    orchestratorCommands.map((name) => installToolCommand({ ...paths, binDir }, name, name)),
  );
}

/**
 * Writes the pull request command (`orch-pr`) into the tools' `bin`
 * directory ({@link installToolCommand}).
 *
 * @param paths - Tool paths.
 * @returns Resolves once the script is in place.
 * @throws Error when the directory or the file cannot be written.
 */
export function installPullRequestCommand(paths: ToolPaths): Promise<void> {
  return installToolCommand(paths, PULL_REQUEST_TOOL_NAME, 'pr');
}

/**
 * Environment variables an agent's processes get for the runner's tools.
 *
 * @remarks
 * The tools' `bin` directory on `PATH` (`orch-pr`), the session id and
 * the tool socket (which `orch-pr` reads), and the variables that keep git
 * from prompting. Nothing secret: a credential is only ever handed to git
 * through its helper.
 *
 * @param paths - Tool paths.
 * @param sessionId - Session id.
 * @param basePath - The `PATH` to extend (the runner's by default).
 * @param orchestrator - Whether to include the orchestrator commands.
 * @param placement - Where to put the tool directories relative to the existing PATH.
 * @returns The variables.
 */
export function agentToolEnvironment(
  paths: ToolPaths,
  sessionId: string,
  basePath: string | undefined = process.env.PATH,
  orchestrator = false,
  placement: 'before' | 'after' = 'before',
): Record<string, string> {
  const dirs = orchestrator ? [join(paths.binDir, 'orchestrator'), paths.binDir] : [paths.binDir];
  if (basePath) {
    if (placement === 'after') dirs.unshift(basePath);
    else dirs.push(basePath);
  }
  return {
    PATH: dirs.join(delimiter),
    [SESSION_ID_ENV]: sessionId,
    [RUNNER_SOCKET_ENV]: paths.socketPath,
    ...GIT_NO_PROMPT_ENV,
  };
}
