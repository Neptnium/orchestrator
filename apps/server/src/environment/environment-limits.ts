import {
  ENVIRONMENT_ERROR_HTTP_STATUS,
  MAX_ENV_TOTAL_LENGTH,
  MAX_ENV_VARIABLES,
} from '@app/protocol';
import { apiError } from '../common/api-error.js';

/** A variable's name and the length of its value, which is all the limits need. */
export interface EnvironmentSize {
  /** Variable name. */
  name: string;
  /** Length of its value, in UTF-16 code units (0 when not set). */
  length: number;
}

/**
 * Checks the limits of an environment after a change.
 *
 * @remarks
 * The change replaces the variables it names and adds the others; the
 * result may hold at most `MAX_ENV_VARIABLES` variables and
 * `MAX_ENV_TOTAL_LENGTH` characters of names and values
 * (`environmentLength`).
 *
 * @param existing - The project's variables now.
 * @param changes - The variables written.
 * @param scope - Kind of environment being checked.
 * @returns Why the change is refused (never quoting a value), or null.
 */
export function environmentLimitProblem(
  existing: readonly EnvironmentSize[],
  changes: readonly EnvironmentSize[],
  scope: 'project' | 'organization' = 'project',
): string | null {
  const result = new Map(existing.map((variable) => [variable.name, variable.length]));
  for (const change of changes) result.set(change.name, change.length);
  if (result.size > MAX_ENV_VARIABLES) {
    return `${scope === 'project' ? 'A project' : 'An organization'} holds at most ${String(MAX_ENV_VARIABLES)} variables`;
  }
  let total = 0;
  for (const [name, length] of result) total += name.length + length;
  if (total > MAX_ENV_TOTAL_LENGTH) {
    return `The names and values of ${scope === 'project' ? 'a project' : 'an organization'} may add up to ${String(MAX_ENV_TOTAL_LENGTH)} characters`;
  }
  return null;
}

/**
 * Enforces the count and size limits of one environment.
 *
 * @param existing - Current variable sizes.
 * @param changes - New and replaced variable sizes.
 * @param scope - Kind of environment being checked.
 * @throws HttpException when the resulting environment exceeds a limit.
 */
export function checkEnvironmentLimits(
  existing: readonly EnvironmentSize[],
  changes: readonly EnvironmentSize[],
  scope: 'project' | 'organization' = 'project',
): void {
  const problem = environmentLimitProblem(existing, changes, scope);
  if (problem !== null)
    throw apiError(ENVIRONMENT_ERROR_HTTP_STATUS, problem, { code: 'limit_reached' });
}
