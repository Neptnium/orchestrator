import { isDeepStrictEqual } from 'node:util';
import {
  type EgressRule,
  INSTALLATION_SETTING_KEYS,
  installationSettingDefinition,
  MAX_ARTIFACT_BYTES,
  MAX_SANDBOX_SESSIONS,
  type SandboxComputeLimits,
  SandboxComputeLimitsSchema,
  SandboxOrphanStopMinutesSchema,
  type SandboxProfile,
  SandboxProfileSchema,
  SandboxRegistrySchema,
} from '@app/protocol';
import { z } from 'zod';
import {
  DEFAULT_RELAY_BYTES_PER_SECOND,
  DEFAULT_RELAY_FRAMES_PER_SECOND,
  LARGEST_BROWSER_FRAME_BYTES,
} from '../browser/frame-rate-limiter.js';
import { parseEgressAllowlist } from '../egress/egress-allowlist.js';
import { MIN_SANDBOX_MEMORY_MIB } from '../sandbox/sandbox-resources.js';

/*
 * Variables that left the server's environment. The environment keeps what
 * belongs to hosting; these were behaviour, and became either a value built
 * into the code or a setting stored in Postgres (docs/upgrade.md,
 * "Environment cleanup"). An installation that still sets them must start
 * as before, so they are read here, apart from the configuration schema,
 * and never stop the server.
 */

/**
 * What a variable that left the environment became.
 *
 * - `constant`: its value is built in. A value set in the environment still
 *   applies for two releases, with a warning, then is ignored.
 * - `setting`: it is changed in the app. The variable is read for the
 *   one-time import of its area (`settings/environment-import.ts`), which
 *   also reports it once it is ignored.
 */
export type LegacyVariableKind = 'constant' | 'setting';

/** One variable that left the environment. */
export interface LegacyVariable<Value> {
  /** What the variable became. */
  readonly kind: LegacyVariableKind;
  /** Reads a set value; a value it refuses is ignored. */
  readonly schema: z.ZodType<Value>;
  /** The built-in value of a constant, or the default of a setting. */
  readonly value: Value;
  /**
   * Gives the built-in value when it depends on the rest of the
   * environment; {@link LegacyVariable.value} otherwise.
   */
  readonly builtIn?: (env: NodeJS.ProcessEnv) => Value;
  /**
   * What the server runs with when the value is refused, in words, for the
   * log. It is always the setting's default, which is never stored: a
   * stand-in that was imported would stay after the variable is corrected.
   */
  readonly applies?: string;
  /**
   * Set for a variable that decides where data goes, who may sign in or
   * how sandboxes are isolated, when its default is not at least as strict
   * as anything a value could have asked: a value that is not valid then
   * stops the start while the environment still decides the setting, as it
   * always did. Nothing is imported, so correcting or removing the
   * variable and starting again works.
   */
  readonly stopsStart?: {
    /** Tells whether a value that is not valid has no stricter stand-in. */
    readonly when: (raw: string) => boolean;
    /** What a valid value looks like, for the message. */
    readonly expected: string;
    /**
     * True when the previous release refused the variable set to nothing
     * (a Secret key that is present but not filled in), instead of reading
     * it as not set: it still is a value that is not valid.
     */
    readonly refusesEmpty?: true;
  };
}

function constant<Value>(
  value: NoInfer<Value>,
  schema: z.ZodType<Value>,
  builtIn?: (env: NodeJS.ProcessEnv) => NoInfer<Value>,
): LegacyVariable<Value> {
  return { kind: 'constant', schema, value, ...(builtIn === undefined ? {} : { builtIn }) };
}

function setting<Value>(
  value: NoInfer<Value>,
  schema: z.ZodType<Value>,
  refusal: Pick<LegacyVariable<NoInfer<Value>>, 'applies' | 'stopsStart'> = {},
): LegacyVariable<Value> {
  return { kind: 'setting', schema, value, ...refusal };
}

/**
 * Tells whether an allowlist that is not valid has no stricter stand-in.
 *
 * @remarks
 * The stand-in is the built-in list. It is stricter than what was written
 * when the value named that list (`default`) or asked for everything (a
 * bare `*`). A list that replaced the built-in one may be narrower than it:
 * falling back would open hosts the operator had closed.
 * @param raw - The value of `ORCH_EGRESS_ALLOWLIST`.
 * @returns True when the built-in list could be more open than what was asked.
 */
function narrowedAllowlist(raw: string): boolean {
  const words = raw
    .split(/[\s,]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase());
  return !words.includes('default') && !words.includes('*');
}

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/**
 * A boolean variable: `true`, `false`, `1` or `0`.
 */
export const booleanVariable = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const integer = (min: number, max = Number.MAX_SAFE_INTEGER): z.ZodType<number> =>
  z.coerce.number().int().min(min).max(max);

/** A runner deadline, within what a Node timer accepts. */
const deadlineMs = integer(1, 2_147_483_647);

const UPSTREAM_URL_EXPECTED = 'an http(s) URL without credentials, query or fragment';

/**
 * Base address of a vendor API the model gateway relays to: `http(s)`,
 * without credentials, query or fragment. Read without its trailing slashes.
 */
const upstreamUrl = z.string().transform((value, ctx) => {
  const url = URL.parse(value);
  if (
    url === null ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    ctx.addIssue({
      code: 'custom',
      message: 'Expected an http(s) URL without credentials, query or fragment',
    });
    return z.NEVER;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
});

const egressAllowlist = z.string().transform((text, ctx): EgressRule[] => {
  try {
    return parseEgressAllowlist(text);
  } catch (error) {
    ctx.addIssue({ code: 'custom', message: (error as Error).message });
    return z.NEVER;
  }
});

/**
 * The largest sandbox as `ORCH_SANDBOX_RESOURCE_MAX` wrote it: a JSON object
 * of CPUs and bytes. Nothing, or blanks, means "the starting size".
 */
const resourceMax = z.string().transform((text, ctx): SandboxComputeLimits | null => {
  if (text.trim() === '') return null;
  try {
    return SandboxComputeLimitsSchema.parse(JSON.parse(text));
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Expected a JSON object with cpus and memoryBytes' });
    return z.NEVER;
  }
});

/** Registries projects may pull images from, separated by commas. */
const registries = z
  .string()
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean),
  )
  .pipe(z.array(SandboxRegistrySchema));

/**
 * The time a Docker runner that lost its server waits before it suspends
 * its sandbox, in minutes. Kubernetes pods are not suspended this way.
 */
export const DOCKER_ORPHAN_STOP_MINUTES = 30;

/**
 * Every variable that left the environment, with the value the server runs
 * with when it is not set.
 *
 * @remarks
 * The four `ORCH_AGENT_*_MS` deadlines belong to the runner
 * (`DEFAULT_AGENT_DEADLINES` in `apps/runner/src/config.ts`); the values
 * here are a copy, used to tell a value an operator changed from one
 * written out with its default. A test compares the two.
 */
export const LEGACY_VARIABLES = {
  // Abuse guards and protocol limits.
  ORCH_MAX_USER_STREAMS: constant(100, integer(1, 10_000)),
  ORCH_MAX_TOKEN_STREAMS: constant(32, integer(1, 10_000)),
  ORCH_RUNNER_CHUNK_MAX_BYTES: constant(32 * MIB, integer(1024)),
  ORCH_RUNNER_CHUNKS_TOTAL_BYTES: constant(64 * MIB, integer(1024)),
  ORCH_RUNNER_EVENT_LOG_MAX_BYTES: constant(256 * MIB, integer(1024)),
  ORCH_RUNNER_INBOUND_CONNECTION_BYTES: constant(16 * MIB, integer(1024)),
  ORCH_RUNNER_INBOUND_CONNECTION_FRAMES: constant(1024, integer(1)),
  ORCH_RUNNER_INBOUND_TOTAL_BYTES: constant(128 * MIB, integer(1024)),
  ORCH_RUNNER_INBOUND_TOTAL_FRAMES: constant(16_384, integer(1)),
  ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND: constant(DEFAULT_RELAY_FRAMES_PER_SECOND, integer(1)),
  ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND: constant(
    DEFAULT_RELAY_BYTES_PER_SECOND,
    integer(LARGEST_BROWSER_FRAME_BYTES),
  ),
  ORCH_RUNNER_CLOCK_SKEW_SECONDS: constant(300, integer(1)),
  ORCH_USAGE_ACCOUNTS_PER_DRIVER: constant(10, integer(1)),
  ORCH_PUSH_SUBSCRIPTIONS_PER_USER: constant(10, integer(1)),
  ORCH_SESSION_HISTORY_PAGE_MAX_BYTES: constant(4 * MIB, integer(1024, 4 * MIB)),
  ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS: constant(24 * 60 * 60, integer(60)),
  ORCH_GITHUB_POLL_INTERVAL_SECONDS: constant(60, integer(1, 86_400)),
  // Sandboxes and their runners.
  ORCH_STOP_TIMEOUT_SECONDS: constant(10, integer(0)),
  ORCH_MONITOR_INTERVAL_MS: constant(2000, integer(100)),
  ORCH_MAX_SESSIONS_PER_SANDBOX: constant(4, integer(1, MAX_SANDBOX_SESSIONS)),
  ORCH_SANDBOX_ORPHAN_STOP_MINUTES: constant(
    DOCKER_ORPHAN_STOP_MINUTES,
    SandboxOrphanStopMinutesSchema,
    (env) => (env.ORCH_SANDBOX_PROVIDER === 'kubernetes' ? 0 : DOCKER_ORPHAN_STOP_MINUTES),
  ),
  ORCH_AGENT_STARTUP_TIMEOUT_MS: constant(30_000, deadlineMs),
  ORCH_AGENT_CANCEL_GRACE_MS: constant(15_000, deadlineMs),
  ORCH_AGENT_DETACH_GRACE_MS: constant(2000, deadlineMs),
  ORCH_AGENT_STOP_GRACE_MS: constant(3000, deadlineMs),
  ORCH_REPO_HEAD_LOOKUP: constant(true, booleanVariable),
  ORCH_TOOL_OUTPUT_INLINE_BYTES: constant(16 * 1024, integer(256)),
  // Stored files and attachments.
  ORCH_BLOB_MAX_OBJECT_BYTES: constant(MAX_ARTIFACT_BYTES, integer(1)),
  ORCH_ATTACHMENT_MAX_USER_COUNT: constant(200, integer(1)),
  ORCH_ATTACHMENT_MAX_USER_BYTES: constant(GIB, integer(1)),
  ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT: constant(10_000, integer(1)),
  ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS: constant(6, integer(1)),
  // Settings › Sandboxes. The size is in vCPU and MiB here, as the variables were.
  ORCH_SANDBOX_CPUS: setting(2, z.coerce.number().positive()),
  ORCH_SANDBOX_MEMORY_MB: setting(2048, integer(MIN_SANDBOX_MEMORY_MIB)),
  // Not valid: no ceiling of its own, so the largest sandbox is the starting size.
  ORCH_SANDBOX_RESOURCE_MAX: setting<SandboxComputeLimits | null>(null, resourceMax, {
    applies: 'the starting size as the largest sandbox',
  }),
  ORCH_SANDBOX_PIDS_LIMIT: setting(512, integer(16)),
  ORCH_MAX_SANDBOXES: setting(5, integer(1)),
  ORCH_SANDBOX_IDLE_STOP_MINUTES: setting(0, z.coerce.number().min(0).max(525_600)),
  // Not valid: standard isolation could be weaker than what was asked, and
  // hardened isolation, once imported, could stop every later start.
  ORCH_SANDBOX_PROFILE: setting<SandboxProfile>('standard', SandboxProfileSchema, {
    stopsStart: { when: () => true, expected: 'standard or hardened', refusesEmpty: true },
  }),
  // Not valid: no registry and no build, which are the defaults.
  ORCH_SANDBOX_ALLOWED_REGISTRIES: setting<string[]>([], registries, { applies: 'no registry' }),
  ORCH_SANDBOX_DOCKERFILE_BUILDS: setting(false, booleanVariable, {
    applies: 'no Dockerfile build',
  }),
  // Settings › Sign-in.
  // Not valid: the default could keep people signed in longer than was asked.
  ORCH_SESSION_TTL_HOURS: setting(24 * 30, integer(1), {
    stopsStart: {
      when: () => true,
      expected: 'a whole number of hours, 1 or more',
      refusesEmpty: true,
    },
  }),
  // Settings › Network.
  // Not valid: the built-in list alone, unless it could be more open than what was asked.
  ORCH_EGRESS_ALLOWLIST: setting(parseEgressAllowlist(undefined), egressAllowlist, {
    applies: 'the built-in list alone',
    stopsStart: {
      when: narrowedAllowlist,
      expected: 'host rules separated by commas, with the word default for the built-in list',
    },
  }),
  // Settings › Data.
  ORCH_SESSION_HISTORY_MAX_BYTES: setting(64 * MIB, integer(1024)),
  ORCH_BLOB_MAX_SESSION_BYTES: setting(512 * MIB, integer(1)),
  ORCH_BLOB_MAX_STORE_BYTES: setting(8 * GIB, integer(1)),
  ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES: setting(2 * GIB, integer(1)),
  ORCH_ATTACHMENT_REFERENCED_TTL_HOURS: setting(0, integer(0)),
  ORCH_AUDIT_RETENTION_DAYS: setting(0, integer(0, 36_500)),
  ORCH_MODEL_USAGE_RETENTION_DAYS: setting(400, integer(1)),
  // Settings › Agents and models.
  // Not valid: agents go through the gateway, the restrictive side.
  // Not valid: direct access could be more open than what was asked.
  ORCH_MODEL_GATEWAY_ONLY: setting(false, booleanVariable, {
    stopsStart: { when: () => true, expected: 'true or false', refusesEmpty: true },
  }),
  // Not valid: an address has no stricter stand-in, and the vendor's own
  // address would send there what was meant for the operator's gateway.
  ORCH_MODEL_GATEWAY_ANTHROPIC_URL: setting('https://api.anthropic.com', upstreamUrl, {
    stopsStart: { when: () => true, expected: UPSTREAM_URL_EXPECTED, refusesEmpty: true },
  }),
  ORCH_MODEL_GATEWAY_OPENAI_URL: setting('https://api.openai.com', upstreamUrl, {
    stopsStart: { when: () => true, expected: UPSTREAM_URL_EXPECTED, refusesEmpty: true },
  }),
} as const;

/** Name of a variable that left the environment. */
export type LegacyVariableName = keyof typeof LEGACY_VARIABLES;

/** Every {@link LegacyVariableName}. */
export const LEGACY_VARIABLE_NAMES = Object.keys(LEGACY_VARIABLES) as LegacyVariableName[];

/**
 * The variables that are not valid when set to nothing, because the
 * previous release refused them empty and they stop the start. No
 * deployment form of the product may pass one empty for an operator who set
 * nothing: tests check the compose files, the chart and the example files.
 */
export const EMPTY_REFUSED_VARIABLES = LEGACY_VARIABLE_NAMES.filter((name) => {
  const variable: LegacyVariable<unknown> = LEGACY_VARIABLES[name];
  return variable.stopsStart?.refusesEmpty === true;
});

/** The four deadlines the server hands to its runners, see {@link LEGACY_VARIABLE_NAMES}. */
export const AGENT_DEADLINE_VARIABLES = [
  'ORCH_AGENT_STARTUP_TIMEOUT_MS',
  'ORCH_AGENT_CANCEL_GRACE_MS',
  'ORCH_AGENT_DETACH_GRACE_MS',
  'ORCH_AGENT_STOP_GRACE_MS',
] as const satisfies readonly LegacyVariableName[];

/** The value each legacy variable gives, by name. */
export type LegacyValues = {
  -readonly [Name in LegacyVariableName]: (typeof LEGACY_VARIABLES)[Name] extends LegacyVariable<
    infer Value
  >
    ? Value
    : never;
};

/** What the environment says about the variables that left it. */
export interface LegacyEnvironment {
  /** The value in effect for each variable: the one set when it is valid, the built-in one otherwise. */
  readonly values: LegacyValues;
  /** Variables set to a valid value, whatever it is. */
  readonly set: ReadonlySet<LegacyVariableName>;
  /**
   * Constants set to another value than the built-in one. The value still
   * applies; a later release ignores it.
   */
  readonly deprecated: readonly LegacyVariableName[];
  /** Variables set to a value that is not valid. It is never applied. */
  readonly invalid: readonly LegacyVariableName[];
  /**
   * Those of {@link LegacyEnvironment.invalid} that no stricter value can
   * stand in for: they stop the start while the environment still decides
   * their setting ({@link startUpRefusals}).
   */
  readonly stopping: readonly LegacyVariableName[];
}

/**
 * Tells what a legacy variable became.
 * @param name - The variable.
 * @returns `constant` or `setting`.
 */
export function legacyVariableKind(name: LegacyVariableName): LegacyVariableKind {
  return LEGACY_VARIABLES[name].kind;
}

/**
 * Gives the value the server runs with when a legacy variable is not set.
 * @param name - The variable.
 * @param env - Environment: one built-in value follows the sandbox provider.
 * @returns The built-in value of a constant, or the default of a setting.
 */
export function legacyVariableDefault<Name extends LegacyVariableName>(
  name: Name,
  env: NodeJS.ProcessEnv = {},
): LegacyValues[Name] {
  const variable: LegacyVariable<unknown> = LEGACY_VARIABLES[name];
  return (variable.builtIn?.(env) ?? variable.value) as LegacyValues[Name];
}

/**
 * Reads the variables that left the environment, without ever failing.
 *
 * @remarks
 * An empty value means "not set", as compose passes `NAME=` for a variable
 * it interpolates from nothing. The exception is a variable that stops the
 * start and that the previous release refused when empty (a gateway
 * address, model access, the isolation, the login lifetime): set to
 * nothing, it is not valid. Compose gives these four their former default
 * for an empty line of `.env`, as its file always did. A value its schema refuses is never
 * applied and is listed. The value in effect is then the built-in one or
 * the setting's default, which the import never stores. Where that default
 * could be more open than what was asked, the variable is also listed as
 * stopping the start ({@link startUpRefusals}).
 * @param env - Environment, usually `process.env`.
 * @returns The values in effect and the variables to report.
 */
export function readLegacyEnvironment(env: NodeJS.ProcessEnv): LegacyEnvironment {
  const values: Partial<Record<LegacyVariableName, unknown>> = {};
  const set = new Set<LegacyVariableName>();
  const deprecated: LegacyVariableName[] = [];
  const invalid: LegacyVariableName[] = [];
  const stopping: LegacyVariableName[] = [];
  for (const name of LEGACY_VARIABLE_NAMES) {
    const variable: LegacyVariable<unknown> = LEGACY_VARIABLES[name];
    const builtIn = legacyVariableDefault(name, env);
    values[name] = builtIn;
    const raw = env[name];
    if (raw === undefined) continue;
    // Set to nothing means not set, except where the previous release
    // refused it: there it is a value like another, and not a valid one.
    if (raw === '' && variable.stopsStart?.refusesEmpty !== true) continue;
    const parsed = variable.schema.safeParse(raw);
    // Kubernetes counts CPU in millicores: less than one would be a pod of `0m`.
    const tooSmall =
      name === 'ORCH_SANDBOX_CPUS' &&
      env.ORCH_SANDBOX_PROVIDER === 'kubernetes' &&
      parsed.success &&
      (parsed.data as number) < 0.001;
    if (!parsed.success || tooSmall) {
      // Never the value that was written, and never a guess: the built-in
      // value or the setting's default stays, which the import never stores.
      invalid.push(name);
      if (variable.stopsStart?.when(raw) === true) stopping.push(name);
      continue;
    }
    values[name] = parsed.data;
    set.add(name);
    if (variable.kind === 'constant' && !isDeepStrictEqual(parsed.data, builtIn)) {
      deprecated.push(name);
    }
  }
  return { values: values as LegacyValues, set, deprecated, invalid, stopping };
}

/** One line to log at start-up about the variables that left the environment. */
export interface EnvironmentNotice {
  /** `error` for a value that was refused, `warn` for one that no longer matters. */
  readonly level: 'warn' | 'error';
  /** The message, without any value. */
  readonly message: string;
  /**
   * The variables concerned and, for a setting, the page that holds it. A
   * refused value also says what the server runs with instead.
   */
  readonly fields: {
    readonly variables: readonly { variable: string; page?: string; applies?: string }[];
  };
}

/** Message of the notice about constants an installation had changed. */
export const DEPRECATED_MESSAGE =
  'environment variables deprecated: their values are built in. They still apply in this release and the next one, and are no longer configurable after that';

/** Message of the notice about values refused before their setting was imported. */
export const REFUSED_MESSAGE =
  'environment variables refused: their values are not valid. Nothing of them was applied or imported: the default named for each, which is at least as strict, applies until the setting is saved in the app';

/** Message of the notice about values that are not valid and no longer matter. */
export const NOT_VALID_MESSAGE =
  'environment variables not valid: they are ignored. A built-in value applies, or the setting saved in the app';

/**
 * Tells a setting that replaced a variable from one born in the app, which has none.
 * @param variable - The variable the registry gives for a setting, if any.
 * @returns True when there is one.
 */
function replacedVariable(variable: string | null): variable is string {
  return variable !== null;
}

/**
 * Lists the settings that replaced an environment variable, by that
 * variable, with the area and the page that hold each one.
 *
 * @remarks
 * A setting that never had a variable is not listed: nothing in the
 * environment can speak for it.
 * @returns The area and the page (as the registry writes it) of each variable.
 */
export function settingsByLegacyVariable(): Map<string, { area: string; page: string }> {
  const settings = new Map<string, { area: string; page: string }>();
  for (const key of INSTALLATION_SETTING_KEYS) {
    const { area, page, legacyVariable } = installationSettingDefinition(key);
    if (replacedVariable(legacyVariable)) settings.set(legacyVariable, { area, page });
  }
  return settings;
}

/**
 * Says what an operator should know about the legacy variables still set,
 * once per start.
 *
 * @remarks
 * Three notices at most, each naming its variables and never a value:
 *
 * - constants an installation had changed: the value still applies, for
 *   two releases (warning);
 * - values that are not valid, for a setting whose area was not imported
 *   yet: the environment would still have decided, so the refusal is an
 *   error. Nothing is applied or imported for them, and the notice names
 *   the page where the setting is saved;
 * - values that are not valid and no longer matter: a constant (the
 *   built-in value applies), or a setting whose area was imported before
 *   this start (the app decides), as a warning.
 *
 * A setting's variable that holds a valid value is not reported here: the
 * import of its area logs what it took, and later what it ignores
 * (`runEnvironmentImport`).
 * @param env - Environment, usually `process.env`.
 * @param imported - Areas whose import was recorded before this start
 *   (`installation_settings_imports`). Without it every area counts as not
 *   imported, the strict side.
 * @returns The notices to log, none when the environment is clean.
 */
export function legacyEnvironmentNotices(
  env: NodeJS.ProcessEnv,
  imported: ReadonlySet<string> = new Set(),
): EnvironmentNotice[] {
  const { deprecated, invalid, stopping } = readLegacyEnvironment(env);
  const settings = settingsByLegacyVariable();
  const notices: EnvironmentNotice[] = [];
  if (deprecated.length > 0) {
    notices.push({
      level: 'warn',
      message: DEPRECATED_MESSAGE,
      fields: { variables: deprecated.map((variable) => ({ variable })) },
    });
  }
  const refused: { variable: string; page: string; applies: string }[] = [];
  const ignored: { variable: string; page?: string }[] = [];
  for (const variable of invalid) {
    const setting = legacyVariableKind(variable) === 'setting' ? settings.get(variable) : undefined;
    if (setting === undefined) ignored.push({ variable });
    else if (imported.has(setting.area)) {
      ignored.push({ variable, page: `Settings › ${setting.page}` });
    } else if (!stopping.includes(variable)) {
      // One that stops the start is reported by startUpRefusals instead.
      const { applies }: LegacyVariable<unknown> = LEGACY_VARIABLES[variable];
      refused.push({
        variable,
        page: `Settings › ${setting.page}`,
        applies: applies ?? 'the default of the setting',
      });
    }
  }
  if (refused.length > 0) {
    notices.push({ level: 'error', message: REFUSED_MESSAGE, fields: { variables: refused } });
  }
  if (ignored.length > 0) {
    notices.push({ level: 'warn', message: NOT_VALID_MESSAGE, fields: { variables: ignored } });
  }
  return notices;
}

/**
 * Lists the values that must stop the start: not valid, for a setting the
 * environment still decides, and whose default could be more open than
 * what was asked.
 *
 * @remarks
 * The one exception to "a variable that left the environment never stops
 * the server". It concerns where data goes, who may sign in and how
 * sandboxes are isolated: the address the model gateway relays to (the
 * vendor's own address would receive what was meant for the operator's
 * gateway), whether agents must go through the gateway, the isolation of
 * sandboxes, how long a login lasts, and an allowlist that replaced the
 * built-in list. The previous release refused the same values at start-up,
 * so no running installation holds one.
 *
 * The start stops before the server runs its imports: nothing of the area
 * is stored, so correcting or removing the variable and starting again
 * works. A stand-in value is never imported for these, because an imported
 * value stays whatever the variable says afterwards. Once the setting's
 * area is imported the variable is ignored whatever it says, and
 * {@link legacyEnvironmentNotices} reports it as a warning.
 * @param env - Environment, usually `process.env`.
 * @param imported - Areas whose import was recorded before this start.
 *   Without it every area counts as not imported, the strict side.
 * @returns One message per variable, naming it, the values it accepts and
 *   the page that holds the setting; never the value. Empty when the server
 *   may start.
 */
export function startUpRefusals(
  env: NodeJS.ProcessEnv,
  imported: ReadonlySet<string> = new Set(),
): string[] {
  const settings = settingsByLegacyVariable();
  const refusals: string[] = [];
  for (const variable of readLegacyEnvironment(env).stopping) {
    const setting = settings.get(variable);
    if (setting === undefined || imported.has(setting.area)) continue;
    const { stopsStart }: LegacyVariable<unknown> = LEGACY_VARIABLES[variable];
    refusals.push(
      `${variable}: expected ${stopsStart?.expected ?? 'a valid value'}. ` +
        `Correct it, or remove it and set Settings › ${setting.page} in the app`,
    );
  }
  return refusals;
}
