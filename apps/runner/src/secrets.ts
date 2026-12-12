import { SECRET_ENV_NAMES, SecretRedactor } from '@app/protocol';

/**
 * The runner's process-wide secret redactor (F07).
 *
 * @remarks
 * Filled with the runner token and the credentials found in the environment
 * when the runner starts, and applied where data leaves the process: log
 * lines (`log.ts`), events written to the buffer (`SessionRuntime.emit`) and
 * frames sent to the server (`ServerConnection.send`).
 */
export const secrets = new SecretRedactor();

/**
 * Copies an environment without the credentials a child does not need.
 *
 * @remarks
 * Git, shell commands and agent CLIs inherit the runner's environment; only
 * the variables listed in `keep` (for example the Claude adapter's own
 * token) are passed on.
 *
 * @param env - Source environment.
 * @param keep - Secret variables this child needs.
 * @returns The filtered environment.
 */
export function withoutSecrets(
  env: NodeJS.ProcessEnv,
  keep: readonly string[] = [],
): NodeJS.ProcessEnv {
  const dropped = new Set<string>(SECRET_ENV_NAMES.filter((name) => !keep.includes(name)));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !dropped.has(name)));
}

/**
 * Copies the sandbox environment for a script or agent CLI.
 *
 * @param env - The runner's process environment.
 * @param keep - Credential variables required by the child.
 * @returns The environment with runner internals and unrelated credentials removed.
 */
export function sandboxEnvironment(
  env: NodeJS.ProcessEnv,
  keep: readonly string[] = [],
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(withoutSecrets(env, keep)).filter(([name]) => !name.startsWith('ORCH_')),
  );
}
