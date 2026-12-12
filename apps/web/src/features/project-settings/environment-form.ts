import {
  EnvValueSchema,
  EnvVarNameSchema,
  isRedactableEnvValue,
  isReservedEnvName,
  MAX_ENV_VARIABLES,
  MIN_SECRET_LENGTH,
  parseDotEnv,
  RESERVED_ENV_PREFIXES,
  SECRET_ENV_NAMES,
  type DotEnvError,
} from '@app/protocol';
import { schemaError } from './validation';

/*
 * Checks of the Environment tab, from the protocol's schemas and
 * `isReservedEnvName`, with the reason a reserved name is refused. No
 * message here ever contains a value: only names, line numbers and counts.
 */

/**
 * Says why a reserved name cannot be used.
 *
 * @param name - A name `isReservedEnvName` refuses.
 * @returns The reason.
 */
export function reservedReason(name: string): string {
  const upper = name.toUpperCase();
  const prefix = RESERVED_ENV_PREFIXES.find((candidate) => upper.startsWith(candidate));
  if (prefix !== undefined) {
    return `Names starting with ${prefix} are reserved for the product's own variables.`;
  }
  if ((SECRET_ENV_NAMES as readonly string[]).includes(upper)) {
    return `${upper} is a credential the sandbox gets from the server; a project variable cannot stand in for it.`;
  }
  return `${upper} is set by the sandbox; a project variable cannot change it.`;
}

/**
 * Checks the name of a new variable.
 *
 * @param name - The name typed.
 * @param existing - Names the project already has.
 * @returns The message, or null when it can be used.
 */
export function newNameProblem(name: string, existing: ReadonlySet<string>): string | null {
  if (name === '') return 'Enter a name';
  if (isReservedEnvName(name)) return reservedReason(name);
  const message = schemaError(EnvVarNameSchema, name, 'a name');
  if (message !== null) return message;
  if (existing.has(name)) return `${name} already exists: use Replace on its row.`;
  return null;
}

/**
 * Checks a value before it is sent.
 *
 * @param value - The value typed.
 * @returns The message, or null when it can be sent. Never contains the value.
 */
export function valueProblem(value: string): string | null {
  return schemaError(EnvValueSchema, value, 'a value');
}

/**
 * The note shown under a value field, before saving.
 *
 * @param value - The value typed.
 * @returns A warning for a value too short to be redacted, a note for an
 *   empty one, or null.
 */
export function valueNote(value: string): { tone: 'warning' | 'note'; text: string } | null {
  if (value === '') {
    return { tone: 'note', text: 'An empty value keeps the name without passing it to sessions.' };
  }
  if (!isRedactableEnvValue(value)) {
    return {
      tone: 'warning',
      text: `Values under ${String(MIN_SECRET_LENGTH)} characters cannot be hidden from logs and session output.`,
    };
  }
  return null;
}

/** What a paste would import, without its values. */
export interface PasteSummary {
  /** Names read, in order. */
  names: string[];
  /** Names that already exist (their values are replaced). */
  replaced: string[];
  /** Names whose value is too short to be redacted. */
  short: string[];
  /** Lines skipped, by number, with the reason. */
  skipped: DotEnvError[];
  /** The project would hold more than `MAX_ENV_VARIABLES` variables. */
  overLimit: boolean;
  /** How many variables the project would hold after the import. */
  total: number;
}

/**
 * Reads a paste with `parseDotEnv` and sums up what it would do.
 *
 * @param text - The pasted text.
 * @param existing - Names the project already has.
 * @returns The variables read (with values, to send) and the summary (without).
 */
export function readPaste(
  text: string,
  existing: ReadonlySet<string>,
): { variables: ReturnType<typeof parseDotEnv>['variables']; summary: PasteSummary } {
  const { variables, errors } = parseDotEnv(text);
  const names = variables.map((variable) => variable.name);
  const added = names.filter((name) => !existing.has(name)).length;
  const total = existing.size + added;
  return {
    variables,
    summary: {
      names,
      replaced: names.filter((name) => existing.has(name)),
      short: variables
        .filter((variable) => variable.value !== '' && !isRedactableEnvValue(variable.value))
        .map((variable) => variable.name),
      skipped: errors,
      overLimit: total > MAX_ENV_VARIABLES,
      total,
    },
  };
}
