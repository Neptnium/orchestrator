import { z } from 'zod';

/**
 * Environment variables that hold credentials. Their values are registered
 * for redaction, and child processes only get the ones they need.
 */
export const SECRET_ENV_NAMES = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'CODEX_API_KEY',
  'ORCH_RUNNER_TOKEN',
  'ORCH_AGENT_CREDENTIAL_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
] as const;

/** Longest variable name, in characters. */
export const MAX_ENV_NAME_LENGTH = 128;

/**
 * Prefixes no project variable may start with, compared without case: the
 * product's own variables (`ORCH_RUNNER_TOKEN`, the script path variables)
 * use them.
 */
export const RESERVED_ENV_PREFIXES = ['ORCH_'] as const;

/**
 * Names no project variable may have, compared without case.
 *
 * @remarks
 * The sandbox's own variables (a project cannot move the agent's home or
 * search path), and the runner's reserved credential names.
 * `GEMINI_API_KEY` remains a valid project variable for existing Google API
 * integrations. Gemini CLI receives its sealed account key over any project
 * value with that name.
 */
export const RESERVED_ENV_NAMES: readonly string[] = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'SHLVL',
  'HOSTNAME',
  ...SECRET_ENV_NAMES.filter((name) => name !== 'GEMINI_API_KEY'),
];

/**
 * Tells whether a variable name is kept for the product or the sandbox.
 *
 * @param name - A variable name.
 * @returns True when it starts with a {@link RESERVED_ENV_PREFIXES} entry or
 *   is one of {@link RESERVED_ENV_NAMES}, case ignored.
 */
export function isReservedEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return (
    RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix)) ||
    RESERVED_ENV_NAMES.includes(upper)
  );
}

/**
 * Schema of a variable name: a POSIX shell name (a letter or `_`, then
 * letters, digits and `_`), not reserved ({@link isReservedEnvName}).
 */
export const EnvVarNameSchema = z
  .string()
  .min(1)
  .max(MAX_ENV_NAME_LENGTH)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use letters, digits and "_", not starting with a digit')
  .refine((name) => !isReservedEnvName(name), 'This name is reserved');
