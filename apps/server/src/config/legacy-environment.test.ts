import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import {
  INSTALLATION_SETTING_KEYS,
  type InstallationSettingArea,
  MAX_BROWSER_FRAME_RATE,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { areasServedFromStore, environmentSettings } from '../settings/areas/index.js';
import { loadConfig } from './config.js';
import {
  AGENT_DEADLINE_VARIABLES,
  LEGACY_VARIABLE_NAMES,
  type LegacyVariableName,
  legacyEnvironmentNotices,
  legacyVariableDefault,
  legacyVariableKind,
  NOT_VALID_MESSAGE,
  settingsByLegacyVariable,
  startUpRefusals,
  readLegacyEnvironment,
  REFUSED_MESSAGE,
} from './legacy-environment.js';

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

const base = { ORCH_DATABASE_URL: 'postgres://x' };

/** What the previous release's compose file gave the server (see the file's header). */
const previousRelease = parseEnv(
  readFileSync(new URL('../../test/fixtures/legacy-compose-server.env', import.meta.url), 'utf8'),
) as Record<string, string>;

/** A configuration as plain data: two loads never share their functions. */
function plain(config: unknown): unknown {
  return JSON.parse(
    JSON.stringify(config, (_key, value: unknown) => {
      if (value instanceof Set) return [...(value as Set<unknown>)];
      if (value instanceof Map) return [...(value as Map<unknown, unknown>)];
      return typeof value === 'function' ? 'function' : value;
    }),
  );
}

function only(kind: 'constant' | 'setting'): LegacyVariableName[] {
  return LEGACY_VARIABLE_NAMES.filter((name) => legacyVariableKind(name) === kind);
}

describe('variables that left the environment', () => {
  it('builds in the value each constant had as a default', () => {
    const { values } = readLegacyEnvironment({});
    expect(Object.fromEntries(only('constant').map((name) => [name, values[name]]))).toEqual({
      ORCH_MAX_USER_STREAMS: 100,
      ORCH_MAX_TOKEN_STREAMS: 32,
      ORCH_RUNNER_CHUNK_MAX_BYTES: 32 * MIB,
      ORCH_RUNNER_CHUNKS_TOTAL_BYTES: 64 * MIB,
      ORCH_RUNNER_EVENT_LOG_MAX_BYTES: 256 * MIB,
      ORCH_RUNNER_INBOUND_CONNECTION_BYTES: 16 * MIB,
      ORCH_RUNNER_INBOUND_CONNECTION_FRAMES: 1024,
      ORCH_RUNNER_INBOUND_TOTAL_BYTES: 128 * MIB,
      ORCH_RUNNER_INBOUND_TOTAL_FRAMES: 16_384,
      ORCH_BROWSER_RELAY_MAX_FRAMES_PER_SECOND: 2 * MAX_BROWSER_FRAME_RATE,
      ORCH_BROWSER_RELAY_MAX_BYTES_PER_SECOND: 8 * MIB,
      ORCH_RUNNER_CLOCK_SKEW_SECONDS: 300,
      ORCH_USAGE_ACCOUNTS_PER_DRIVER: 10,
      ORCH_PUSH_SUBSCRIPTIONS_PER_USER: 10,
      ORCH_SESSION_HISTORY_PAGE_MAX_BYTES: 4 * MIB,
      ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS: 86_400,
      ORCH_GITHUB_POLL_INTERVAL_SECONDS: 60,
      ORCH_STOP_TIMEOUT_SECONDS: 10,
      ORCH_MONITOR_INTERVAL_MS: 2000,
      ORCH_MAX_SESSIONS_PER_SANDBOX: 4,
      ORCH_SANDBOX_ORPHAN_STOP_MINUTES: 30,
      ORCH_AGENT_STARTUP_TIMEOUT_MS: 30_000,
      ORCH_AGENT_CANCEL_GRACE_MS: 15_000,
      ORCH_AGENT_DETACH_GRACE_MS: 2000,
      ORCH_AGENT_STOP_GRACE_MS: 3000,
      ORCH_REPO_HEAD_LOOKUP: true,
      ORCH_TOOL_OUTPUT_INLINE_BYTES: 16_384,
      ORCH_BLOB_MAX_OBJECT_BYTES: 100 * MIB,
      ORCH_ATTACHMENT_MAX_USER_COUNT: 200,
      ORCH_ATTACHMENT_MAX_USER_BYTES: GIB,
      ORCH_ATTACHMENT_MAX_USER_TOTAL_COUNT: 10_000,
      ORCH_ATTACHMENT_UNREFERENCED_TTL_HOURS: 6,
    });
  });

  it('gives the previous release the same values, as its compose file wrote them out', () => {
    // Every default the previous compose file passed is the value now built in.
    const legacy = readLegacyEnvironment(previousRelease);
    expect(legacy.invalid).toEqual([]);
    expect(legacy.deprecated).toEqual([]);
    expect(legacy.values).toEqual(readLegacyEnvironment({}).values);
    expect(legacyEnvironmentNotices(previousRelease)).toEqual([]);
    // And it passed most of these variables: the fixture is a real upgrade.
    expect(LEGACY_VARIABLE_NAMES.filter((name) => name in previousRelease).length).toBeGreaterThan(
      30,
    );
  });

  it('starts from the environment of the previous release, unchanged', () => {
    const hostingOnly = Object.fromEntries(
      Object.entries(previousRelease).filter(
        ([name]) => !(LEGACY_VARIABLE_NAMES as string[]).includes(name),
      ),
    );
    const upgraded = loadConfig(previousRelease);
    const fresh = loadConfig(hostingOnly);
    // The deadlines the previous .env wrote out are still handed to runners.
    const deadlines = Object.fromEntries(
      AGENT_DEADLINE_VARIABLES.map((name) => [name, String(legacyVariableDefault(name))]),
    );
    expect(upgraded.sandbox.runnerEnv).toEqual({ ...fresh.sandbox.runnerEnv, ...deadlines });
    expect(plain({ ...upgraded, sandbox: { ...upgraded.sandbox, runnerEnv: {} } })).toEqual(
      plain({ ...fresh, sandbox: { ...fresh.sandbox, runnerEnv: {} } }),
    );
  });

  it('still applies a constant an operator had changed, and says it will not for long', () => {
    const env = {
      ...base,
      ORCH_MAX_USER_STREAMS: '250',
      ORCH_STOP_TIMEOUT_SECONDS: '25',
      ORCH_REPO_HEAD_LOOKUP: 'false',
      // Written out with its default: nothing to say.
      ORCH_MAX_TOKEN_STREAMS: '32',
    };
    const config = loadConfig(env);
    expect(config.streamLimits).toEqual({ perUser: 250, perToken: 32 });
    expect(config.sandbox.stopTimeoutSeconds).toBe(25);
    expect(config.projects.repoHeadLookup).toBe(false);
    const warnings = legacyEnvironmentNotices(env);
    expect(warnings).toEqual([
      {
        level: 'warn',
        // Says until when: this release and the next one.
        message: expect.stringContaining('no longer configurable after') as string,
        fields: {
          variables: [
            { variable: 'ORCH_MAX_USER_STREAMS' },
            { variable: 'ORCH_STOP_TIMEOUT_SECONDS' },
            { variable: 'ORCH_REPO_HEAD_LOOKUP' },
          ],
        },
      },
    ]);
    // Names only: a value never reaches the logs.
    expect(JSON.stringify(warnings)).not.toMatch(/250|"25"/);
  });

  it('never applies a value that is not valid, and starts when the default is at least as strict', () => {
    const env = {
      ...base,
      ORCH_MONITOR_INTERVAL_MS: '5',
      ORCH_AGENT_STOP_GRACE_MS: 'soon',
      ORCH_EGRESS_ALLOWLIST: 'default,not a host!',
      ORCH_AUDIT_RETENTION_DAYS: 'forever',
      ORCH_SANDBOX_ALLOWED_REGISTRIES: 'registry.example.com,not a registry!',
    };
    const config = loadConfig(env);
    const fresh = loadConfig(base);
    // Exactly the server of an environment without these variables.
    expect(plain(config)).toEqual(plain(fresh));
    expect(config.sandbox.monitorIntervalMs).toBe(2000);
    expect(config.sandbox.runnerEnv).not.toHaveProperty('ORCH_AGENT_STOP_GRACE_MS');
    expect([...config.sandbox.allowedRegistries]).toEqual([]);
    expect(startUpRefusals(env)).toEqual([]);

    // Before the import of their area the environment would still have
    // decided these settings: refusing the value is an error, with the page
    // where the setting is saved and what the server runs with instead. A
    // constant's built-in value applies anyway.
    const settings = [
      {
        variable: 'ORCH_SANDBOX_ALLOWED_REGISTRIES',
        page: 'Settings › Sandboxes › Project images',
        applies: 'no registry',
      },
      {
        variable: 'ORCH_EGRESS_ALLOWLIST',
        page: 'Settings › Network › Allowed hosts',
        applies: 'the built-in list alone',
      },
      {
        variable: 'ORCH_AUDIT_RETENTION_DAYS',
        page: 'Settings › Data › Retention',
        applies: 'the default of the setting',
      },
    ];
    const pages = settings.map(({ variable, page }) => ({ variable, page }));
    const constants = [
      { variable: 'ORCH_MONITOR_INTERVAL_MS' },
      { variable: 'ORCH_AGENT_STOP_GRACE_MS' },
    ];
    expect(legacyEnvironmentNotices(env)).toEqual([
      { level: 'error', message: REFUSED_MESSAGE, fields: { variables: settings } },
      { level: 'warn', message: NOT_VALID_MESSAGE, fields: { variables: constants } },
    ]);
    expect(REFUSED_MESSAGE).toMatch(/refused.*not valid.*Nothing of them was applied or imported/);

    // Once an area was imported the app decides its settings: the variable
    // no longer matters, and a value that is not valid is only a warning.
    expect(legacyEnvironmentNotices(env, new Set(['network', 'data']))).toEqual([
      { level: 'error', message: REFUSED_MESSAGE, fields: { variables: [settings[0]] } },
      {
        level: 'warn',
        message: NOT_VALID_MESSAGE,
        fields: { variables: [...constants, pages[1], pages[2]] },
      },
    ]);
    const all = new Set(['sandboxes', 'network', 'data']);
    expect(legacyEnvironmentNotices(env, all).map(({ level }) => level)).toEqual(['warn']);
    // Names, pages and what applies only.
    expect(JSON.stringify(legacyEnvironmentNotices(env))).not.toMatch(
      /forever|not a registry|not a host/,
    );
  });

  it('never hands the import a stand-in for a value that is not valid', () => {
    // A value the import stored would stay after the variable is corrected.
    // So a refused value either stops the start, or leaves exactly what an
    // environment without the variable gives: the default, never stored.
    const samples: Partial<Record<LegacyVariableName, string[]>> = {
      ORCH_SANDBOX_CPUS: ['0', 'two'],
      ORCH_SANDBOX_MEMORY_MB: ['1', '1.5'],
      ORCH_SANDBOX_RESOURCE_MAX: ['4', '{"cpus":4}', 'not json'],
      ORCH_SANDBOX_PIDS_LIMIT: ['4'],
      ORCH_MAX_SANDBOXES: ['0'],
      ORCH_SANDBOX_IDLE_STOP_MINUTES: ['-1'],
      ORCH_SANDBOX_PROFILE: ['hardend', 'HARDENED'],
      ORCH_SANDBOX_ALLOWED_REGISTRIES: ['registry.example.com,not a registry!'],
      ORCH_SANDBOX_DOCKERFILE_BUILDS: ['yes'],
      ORCH_SESSION_TTL_HOURS: ['0', '0.5'],
      ORCH_EGRESS_ALLOWLIST: ['*', 'default,*', 'registry.internal,not a host!', '*.com'],
      ORCH_SESSION_HISTORY_MAX_BYTES: ['1'],
      ORCH_BLOB_MAX_SESSION_BYTES: ['0'],
      ORCH_BLOB_MAX_STORE_BYTES: ['-1'],
      ORCH_ATTACHMENT_MAX_USER_TOTAL_BYTES: ['x'],
      ORCH_ATTACHMENT_REFERENCED_TTL_HOURS: ['never'],
      ORCH_AUDIT_RETENTION_DAYS: ['forever'],
      ORCH_MODEL_USAGE_RETENTION_DAYS: ['0'],
      ORCH_MODEL_GATEWAY_ONLY: ['yes', 'TRUE'],
      ORCH_MODEL_GATEWAY_ANTHROPIC_URL: ['gateway.internal:8443'],
      ORCH_MODEL_GATEWAY_OPENAI_URL: ['ftp://models.example'],
    };
    // Every variable that became a setting has a sample.
    expect(Object.keys(samples).sort()).toEqual([...only('setting')].sort());
    const defaults = environmentSettings(loadConfig(base));
    const stopping: string[] = [];
    for (const [variable, values] of Object.entries(samples)) {
      for (const value of values) {
        const env = { ...base, [variable]: value };
        expect(readLegacyEnvironment(env).invalid, `${variable}=${value}`).toEqual([variable]);
        // What the import would compare with the store: the defaults, so nothing to write.
        expect(environmentSettings(loadConfig(env)), `${variable}=${value}`).toEqual(defaults);
        if (startUpRefusals(env).length > 0) stopping.push(`${variable}=${value}`);
      }
    }
    // The ones that decide where data goes, who may sign in or the
    // isolation, and whose default could be more open than what was asked.
    expect(stopping).toEqual([
      'ORCH_SANDBOX_PROFILE=hardend',
      'ORCH_SANDBOX_PROFILE=HARDENED',
      'ORCH_SESSION_TTL_HOURS=0',
      'ORCH_SESSION_TTL_HOURS=0.5',
      'ORCH_EGRESS_ALLOWLIST=registry.internal,not a host!',
      'ORCH_EGRESS_ALLOWLIST=*.com',
      'ORCH_MODEL_GATEWAY_ONLY=yes',
      'ORCH_MODEL_GATEWAY_ONLY=TRUE',
      'ORCH_MODEL_GATEWAY_ANTHROPIC_URL=gateway.internal:8443',
      'ORCH_MODEL_GATEWAY_OPENAI_URL=ftp://models.example',
    ]);
  });

  it('keeps refusing to start where no stricter value exists, until the setting is imported', () => {
    // Where data goes and who may sign in. The previous release stopped at
    // start-up for each of these values, so no running installation has one.
    const cases: [variable: string, value: string, area: string, page: string][] = [
      // The vendor's own address would receive what was meant for a gateway.
      ['ORCH_MODEL_GATEWAY_ANTHROPIC_URL', 'gateway.internal:8443', 'agents', 'Providers'],
      ['ORCH_MODEL_GATEWAY_OPENAI_URL', 'ftp://models.example', 'agents', 'Providers'],
      // Direct access could be more open than what was asked.
      ['ORCH_MODEL_GATEWAY_ONLY', 'yes', 'agents', 'Model access'],
      // Standard isolation could be weaker than what was asked; hardened
      // isolation, once imported, could stop every later start.
      ['ORCH_SANDBOX_PROFILE', 'hardend', 'sandboxes', 'Isolation'],
      // The default (30 days) could be longer than what was asked.
      ['ORCH_SESSION_TTL_HOURS', '0.5', 'signIn', 'Stay signed in for'],
      // A list that replaced the built-in one may be narrower than it.
      ['ORCH_EGRESS_ALLOWLIST', 'registry.internal,not a host!', 'network', 'Allowed hosts'],
      ['ORCH_EGRESS_ALLOWLIST', '*.com', 'network', 'Allowed hosts'],
    ];
    for (const [variable, value, area, page] of cases) {
      const env = { ...base, [variable]: value };
      // The configuration loads: only the start, before the import, refuses.
      expect(() => loadConfig(env), variable).not.toThrow();
      const refusals = startUpRefusals(env);
      expect(refusals, variable).toHaveLength(1);
      expect(refusals[0]).toMatch(new RegExp(`^${variable}: expected .+ Correct it, or remove it`));
      expect(refusals[0]).toContain(`› ${page}`);
      expect(refusals[0]).not.toContain(value);
      // Nothing claims that a safe value applies: the server does not start.
      expect(legacyEnvironmentNotices(env), variable).toEqual([]);
      // After the import the variable is ignored, whatever it says.
      expect(startUpRefusals(env, new Set([area])), variable).toEqual([]);
      expect(legacyEnvironmentNotices(env, new Set([area])), variable).toEqual([
        {
          level: 'warn',
          message: NOT_VALID_MESSAGE,
          fields: { variables: [{ variable, page: expect.stringContaining(page) as string }] },
        },
      ]);
    }
    // The import of another area changes nothing.
    expect(
      startUpRefusals({ ...base, ORCH_MODEL_GATEWAY_OPENAI_URL: 'x' }, new Set(['network'])),
    ).toHaveLength(1);
    // Several at once are all named.
    expect(
      startUpRefusals({
        ...base,
        ORCH_MODEL_GATEWAY_ANTHROPIC_URL: 'x',
        ORCH_SESSION_TTL_HOURS: 'x',
      }),
    ).toHaveLength(2);
    // Valid values, and no value at all, never stop the start.
    expect(startUpRefusals(base)).toEqual([]);
    expect(
      startUpRefusals({
        ...base,
        ORCH_MODEL_GATEWAY_ANTHROPIC_URL: 'https://gateway.internal:8443/anthropic',
        ORCH_SESSION_TTL_HOURS: '12',
        ORCH_EGRESS_ALLOWLIST: 'registry.internal',
      }),
    ).toEqual([]);
  });

  it('falls back to the built-in list for an allowlist that named it or asked for everything', () => {
    for (const value of ['*', 'default,*', 'default,https://example.com/path', 'a.example,*']) {
      const env = { ...base, ORCH_EGRESS_ALLOWLIST: value };
      expect(loadConfig(env).egress.allowlist, value).toEqual(loadConfig(base).egress.allowlist);
      expect(startUpRefusals(env), value).toEqual([]);
    }
    // The values the previous release accepted keep their meaning.
    expect(loadConfig({ ...base, ORCH_MODEL_GATEWAY_ONLY: 'true' }).modelGateway.only).toBe(true);
    expect(loadConfig({ ...base, ORCH_MODEL_GATEWAY_ONLY: '0' }).modelGateway.only).toBe(false);
    expect(loadConfig({ ...base, ORCH_SANDBOX_PROFILE: 'hardened' }).sandbox.profile).toBe(
      'hardened',
    );
  });

  it('still gives the import the value of a variable that became a setting', () => {
    const config = loadConfig({
      ...base,
      ORCH_SESSION_TTL_HOURS: '12',
      ORCH_AUDIT_RETENTION_DAYS: '90',
      ORCH_BLOB_MAX_STORE_BYTES: String(GIB),
      ORCH_MODEL_GATEWAY_ONLY: 'true',
      ORCH_MODEL_GATEWAY_OPENAI_URL: 'https://models.example/v1/',
      ORCH_EGRESS_ALLOWLIST: 'registry.example.com',
    });
    expect(config.sessionTtlHours).toBe(12);
    expect(config.audit.retentionDays).toBe(90);
    expect(config.blob.maxStoreBytes).toBe(GIB);
    expect(config.modelGateway.only).toBe(true);
    expect(config.modelGateway.upstreams.openai).toBe('https://models.example/v1');
    expect(config.egress.allowlist).toEqual([
      { host: 'registry.example.com', wildcard: false, port: null },
    ]);
  });

  it('reads an empty value as not set, except where the previous release refused it', () => {
    const empty = Object.fromEntries(LEGACY_VARIABLE_NAMES.map((name) => [name, '']));
    const legacy = readLegacyEnvironment(empty);
    expect(legacy.set.size).toBe(0);
    // Never applied: the values are those of an environment without the variables.
    expect(legacy.values).toEqual(readLegacyEnvironment({}).values);
    // A Secret key that is present but not filled in is a value like
    // another for these five: the previous release stopped at start-up for
    // it (an address that is not one, a boolean, a profile, a number of
    // hours), and reading it as "not set" would open what it was meant to
    // close. The allowlist was read as the built-in list when empty, and
    // still is.
    const refused = [
      'ORCH_SANDBOX_PROFILE',
      'ORCH_SESSION_TTL_HOURS',
      'ORCH_MODEL_GATEWAY_ONLY',
      'ORCH_MODEL_GATEWAY_ANTHROPIC_URL',
      'ORCH_MODEL_GATEWAY_OPENAI_URL',
    ];
    expect(legacy.invalid).toEqual(refused);
    expect(legacy.stopping).toEqual(refused);
    for (const variable of refused) {
      const env = { ...base, [variable]: '' };
      // Before the import: the start is refused, and nothing is stored.
      expect(startUpRefusals(env), variable).toEqual([
        expect.stringMatching(new RegExp(`^${variable}: expected `)),
      ]);
      expect(environmentSettings(loadConfig(env)), variable).toEqual(
        environmentSettings(loadConfig(base)),
      );
      // After it: ignored like any other value, with the warning.
      const area = settingsByLegacyVariable().get(variable)?.area ?? '';
      expect(startUpRefusals(env, new Set([area])), variable).toEqual([]);
      expect(
        legacyEnvironmentNotices(env, new Set([area])).map(({ level }) => level),
        variable,
      ).toEqual(['warn']);
    }
    // The model route of a server whose address variable is empty is never
    // decided by a start: it stops before the import.
    expect(startUpRefusals({ ...base, ORCH_MODEL_GATEWAY_ANTHROPIC_URL: '' })[0]).toContain(
      'Settings › Agents and models › Providers',
    );
    expect(startUpRefusals({ ...base, ORCH_EGRESS_ALLOWLIST: '' })).toEqual([]);
  });

  it('suspends an orphan Docker sandbox after 30 minutes, and never a Kubernetes pod', () => {
    expect(legacyVariableDefault('ORCH_SANDBOX_ORPHAN_STOP_MINUTES')).toBe(30);
    const kubernetes = { ...base, ORCH_SANDBOX_PROVIDER: 'kubernetes' };
    expect(legacyVariableDefault('ORCH_SANDBOX_ORPHAN_STOP_MINUTES', kubernetes)).toBe(0);
    // The chart of the previous release passed 0: not a change to report.
    expect(
      legacyEnvironmentNotices({ ...kubernetes, ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '0' }),
    ).toEqual([]);
    expect(
      legacyEnvironmentNotices({ ...base, ORCH_SANDBOX_ORPHAN_STOP_MINUTES: '0' }),
    ).toHaveLength(1);
  });

  it('copies the deadlines of the runner exactly', () => {
    // The runner owns these values; the server's copy only tells a changed
    // value from a default written out. The two packages share no module.
    const runner = readFileSync(new URL('../../../runner/src/config.ts', import.meta.url), 'utf8');
    const declared = /DEFAULT_AGENT_DEADLINES: Readonly<AgentDeadlines> = \{([^}]*)\}/.exec(runner);
    expect(declared).not.toBeNull();
    const defaults: Record<string, number> = {};
    for (const [, name, value] of (declared?.[1] ?? '').matchAll(/(\w+):\s*([\d_]+)/g)) {
      if (name !== undefined) defaults[name] = Number(value?.replaceAll('_', ''));
    }
    expect(defaults).toEqual({
      agentStartupTimeoutMs: legacyVariableDefault('ORCH_AGENT_STARTUP_TIMEOUT_MS'),
      agentCancelGraceMs: legacyVariableDefault('ORCH_AGENT_CANCEL_GRACE_MS'),
      agentDetachGraceMs: legacyVariableDefault('ORCH_AGENT_DETACH_GRACE_MS'),
      agentStopGraceMs: legacyVariableDefault('ORCH_AGENT_STOP_GRACE_MS'),
    });
  });

  it('hands runners byte limits equal to the defaults they were built with', () => {
    const mebibytes = (file: string, constant: string): number => {
      const source = readFileSync(new URL(`../../../runner/src/${file}`, import.meta.url), 'utf8');
      const declared = new RegExp(`${constant} = (\\d+) \\* 1024 \\*\\* 2;`).exec(source);
      expect(declared, constant).not.toBeNull();
      return Number(declared?.[1]) * MIB;
    };
    const { runnerEnv } = loadConfig(base).sandbox;
    expect(runnerEnv.ORCH_RUNNER_CHUNK_MAX_BYTES).toBe(
      String(mebibytes('config.ts', 'DEFAULT_CHUNK_MAX_BYTES')),
    );
    expect(runnerEnv.ORCH_RUNNER_EVENT_LOG_MAX_BYTES).toBe(
      String(mebibytes('store/session-store.ts', 'DEFAULT_EVENT_LOG_MAX_BYTES')),
    );
  });

  it('covers every setting of an area read from the store that replaced a variable', () => {
    const served = areasServedFromStore();
    // A setting born in the app has no variable, and nothing to read here.
    const replaced = [...settingsByLegacyVariable()].filter(([, { area }]) =>
      served.has(area as InstallationSettingArea),
    );
    expect(replaced.length).toBeGreaterThan(0);
    for (const [variable] of replaced) {
      expect(LEGACY_VARIABLE_NAMES, variable).toContain(variable);
      expect(legacyVariableKind(variable as LegacyVariableName)).toBe('setting');
    }
    // And no variable is called a setting without one.
    const registered = settingsByLegacyVariable();
    expect(only('setting').filter((name) => !registered.has(name))).toEqual([]);
    // Every registered key is either listed by its variable or has none.
    expect(registered.size).toBeLessThanOrEqual(INSTALLATION_SETTING_KEYS.length);
  });
});
