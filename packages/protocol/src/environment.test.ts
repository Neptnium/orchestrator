import { describe, expect, it } from 'vitest';
import {
  EnvironmentApiErrorSchema,
  environmentLength,
  EnvironmentVariableListSchema,
  EnvironmentVariableSchema,
  EnvValueSchema,
  EnvVarNameSchema,
  EventPayloadSchemas,
  ImportEnvironmentRequestSchema,
  isRedactableEnvValue,
  isReservedEnvName,
  MAX_ENV_VALUE_LENGTH,
  MAX_ENV_VARIABLES,
  parseDotEnv,
  PutEnvironmentVariableRequestSchema,
  RUNNER_CAPABILITIES,
  RUNNER_ENVIRONMENT_HTTP_STATUS,
  RunnerCommandSchema,
  RunnerEnvironmentErrorSchema,
  RunnerEnvironmentRequestSchema,
  RunnerEnvironmentResponseSchema,
  runnerEnvironmentPath,
  SECRET_ENV_NAMES,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2e5f';
const TS = '2026-12-12T09:00:00.000Z';
const SECRET = 'gzctf-token-0123456789abcdef';

describe('variable names', () => {
  it('accept POSIX names', () => {
    for (const name of ['GZCTF_URL', 'gzctf_token', '_PRIVATE', 'A1']) {
      expect(EnvVarNameSchema.safeParse(name).success).toBe(true);
    }
  });

  it('accepts existing Google credential names for project variables', () => {
    for (const name of ['GOOGLE_API_KEY', 'GEMINI_API_KEY']) {
      expect(EnvVarNameSchema.safeParse(name).success).toBe(true);
    }
  });

  it('refuse malformed names', () => {
    for (const name of ['', '1A', 'A-B', 'A B', 'É', 'A=B', 'x'.repeat(129)]) {
      expect(EnvVarNameSchema.safeParse(name).success).toBe(false);
    }
  });

  it('refuse the reserved prefix and names, case ignored', () => {
    for (const name of [
      'ORCH_RUNNER_TOKEN',
      'orch_x',
      'ORCH_WORKTREE',
      'PATH',
      'home',
      'GH_TOKEN',
    ]) {
      expect(isReservedEnvName(name)).toBe(true);
      expect(EnvVarNameSchema.safeParse(name).success).toBe(false);
    }
    for (const name of SECRET_ENV_NAMES) {
      expect(isReservedEnvName(name)).toBe(name !== 'GEMINI_API_KEY');
    }
    expect(isReservedEnvName('ORCHESTRA')).toBe(false);
    expect(isReservedEnvName('MY_PATH')).toBe(false);
  });
});

describe('values', () => {
  it('may be empty or span lines, but hold no NUL and stay bounded', () => {
    expect(EnvValueSchema.safeParse('').success).toBe(true);
    expect(EnvValueSchema.safeParse('-----BEGIN KEY-----\nabc\n-----END KEY-----').success).toBe(
      true,
    );
    expect(EnvValueSchema.safeParse('a\0b').success).toBe(false);
    expect(EnvValueSchema.safeParse('x'.repeat(MAX_ENV_VALUE_LENGTH + 1)).success).toBe(false);
  });

  it('are redactable from the redactor minimum on', () => {
    expect(isRedactableEnvValue('3000')).toBe(false);
    expect(isRedactableEnvValue(SECRET)).toBe(true);
  });

  it('add up names and values', () => {
    expect(
      environmentLength([
        { name: 'AB', value: 'cde' },
        { name: 'F', value: '' },
      ]),
    ).toBe(6);
  });
});

describe('the environment list (write-only values)', () => {
  const listed = { name: 'GZCTF_TOKEN', set: true, updatedAt: TS };

  it('parses names, the set flag and the update time', () => {
    expect(EnvironmentVariableSchema.parse(listed)).toEqual(listed);
    expect(
      EnvironmentVariableListSchema.parse([listed, { ...listed, name: 'B', set: false }]),
    ).toHaveLength(2);
  });

  it('cannot hold a value: a body with one is refused', () => {
    expect(EnvironmentVariableSchema.safeParse({ ...listed, value: SECRET }).success).toBe(false);
    expect(EnvironmentVariableListSchema.safeParse([{ ...listed, value: SECRET }]).success).toBe(
      false,
    );
    expect(Object.keys(EnvironmentVariableSchema.shape).sort()).toEqual([
      'name',
      'set',
      'updatedAt',
    ]);
  });

  it('caps the list', () => {
    const many = Array.from({ length: MAX_ENV_VARIABLES + 1 }, (_, i) => ({
      ...listed,
      name: `V${String(i)}`,
    }));
    expect(EnvironmentVariableListSchema.safeParse(many).success).toBe(false);
  });

  it('never reaches an event or a runner command', () => {
    // No payload or command has a field that could carry the variables.
    const forbidden = ['value', 'variables', 'environment', 'env'];
    for (const [type, schema] of Object.entries(EventPayloadSchemas)) {
      const keys = Object.keys((schema as unknown as { shape: object }).shape);
      for (const key of forbidden) expect(keys, type).not.toContain(key);
    }
    for (const option of RunnerCommandSchema.options) {
      for (const key of forbidden) expect(Object.keys(option.shape)).not.toContain(key);
    }
  });
});

describe('environment requests', () => {
  it('put takes the value, even empty', () => {
    expect(PutEnvironmentVariableRequestSchema.parse({ value: SECRET })).toEqual({ value: SECRET });
    expect(PutEnvironmentVariableRequestSchema.parse({ value: '' })).toEqual({ value: '' });
    expect(PutEnvironmentVariableRequestSchema.safeParse({}).success).toBe(false);
  });

  it('import takes unique valid names, at least one', () => {
    const variables = [
      { name: 'GZCTF_URL', value: 'http://localhost:8080' },
      { name: 'GZCTF_TOKEN', value: SECRET },
    ];
    expect(ImportEnvironmentRequestSchema.parse({ variables })).toEqual({ variables });
    expect(ImportEnvironmentRequestSchema.safeParse({ variables: [] }).success).toBe(false);
    expect(
      ImportEnvironmentRequestSchema.safeParse({ variables: [...variables, variables[0]] }).success,
    ).toBe(false);
    expect(
      ImportEnvironmentRequestSchema.safeParse({ variables: [{ name: 'PATH', value: '/x' }] })
        .success,
    ).toBe(false);
  });

  it('a refused change has its code', () => {
    const body = {
      statusCode: 409,
      error: 'Conflict',
      message: 'At most 100 variables',
      code: 'limit_reached',
    };
    expect(EnvironmentApiErrorSchema.parse(body)).toEqual(body);
    const noKey = { ...body, message: 'No key', code: 'encryption_key_missing' };
    expect(EnvironmentApiErrorSchema.parse(noKey)).toEqual(noKey);
    expect(EnvironmentApiErrorSchema.safeParse({ ...body, code: 'other' }).success).toBe(false);
  });
});

describe('parseDotEnv', () => {
  it('reads the documented subset', () => {
    const text = [
      '# GZCTF',
      '',
      'GZCTF_URL=http://localhost:8080',
      'export GZCTF_TOKEN = gzctf-token # the admin token',
      "SINGLE='it''s raw \\n'",
      'DOUBLE="line 1\\nline \\"2\\"" # comment',
      'EMPTY=',
      'HASH=a#b',
      '  INDENTED=yes  ',
    ].join('\r\n');
    expect(parseDotEnv(text)).toEqual({
      variables: [
        { name: 'GZCTF_URL', value: 'http://localhost:8080' },
        { name: 'GZCTF_TOKEN', value: 'gzctf-token' },
        { name: 'DOUBLE', value: 'line 1\nline "2"' },
        { name: 'EMPTY', value: '' },
        { name: 'HASH', value: 'a#b' },
        { name: 'INDENTED', value: 'yes' },
      ],
      errors: [{ line: 5, message: 'Unexpected text after the closing quote' }],
    });
  });

  it('reads a double-quoted value over several lines, keeping its spaces', () => {
    const text = 'KEY="-----BEGIN KEY-----  \nabc\n-----END KEY-----"\nNEXT=1';
    expect(parseDotEnv(text)).toEqual({
      variables: [
        { name: 'KEY', value: '-----BEGIN KEY-----  \nabc\n-----END KEY-----' },
        { name: 'NEXT', value: '1' },
      ],
      errors: [],
    });
  });

  it('keeps an empty value before an inline comment and preserves literal hashes', () => {
    expect(parseDotEnv('EMPTY= # comment\nTAB=\t# comment\nHASH=#literal\nQUOTED= " # "')).toEqual({
      variables: [
        { name: 'EMPTY', value: '' },
        { name: 'TAB', value: '' },
        { name: 'HASH', value: '#literal' },
        { name: 'QUOTED', value: ' # ' },
      ],
      errors: [],
    });
  });

  it('keeps the last of a name defined twice', () => {
    expect(parseDotEnv('A=1\nB=2\nA=3').variables).toEqual([
      { name: 'B', value: '2' },
      { name: 'A', value: '3' },
    ]);
  });

  it('skips and reports bad lines without quoting their values', () => {
    const result = parseDotEnv(
      [
        'NO_EQUALS',
        '1BAD=x',
        `ORCH_RUNNER_TOKEN=${SECRET}`,
        "Q='open",
        'OK=1',
        'D="never closed',
        'AFTER=1',
      ].join('\n'),
    );
    expect(result.variables).toEqual([{ name: 'OK', value: '1' }]);
    expect(result.errors.map((error) => error.line)).toEqual([1, 2, 3, 4, 6]);
    expect(result.errors.find((error) => error.line === 3)?.message).toBe('This name is reserved');
    expect(JSON.stringify(result.errors)).not.toContain(SECRET);
  });

  it('stops at the variable limit', () => {
    const text = Array.from({ length: MAX_ENV_VARIABLES + 2 }, (_, i) => `V${String(i)}=x`).join(
      '\n',
    );
    const result = parseDotEnv(text);
    expect(result.variables).toHaveLength(MAX_ENV_VARIABLES);
    expect(result.errors).toHaveLength(2);
  });
});

describe('the runner environment route', () => {
  it('has a path per session', () => {
    expect(runnerEnvironmentPath(ID)).toBe(`/api/runner/sessions/${ID}/environment`);
    expect(() => runnerEnvironmentPath('../x')).toThrow();
  });

  it('answers the values with the request id', () => {
    expect(RunnerEnvironmentRequestSchema.parse({ requestId: ID })).toEqual({ requestId: ID });
    const answer = { requestId: ID, variables: [{ name: 'GZCTF_TOKEN', value: SECRET }] };
    expect(RunnerEnvironmentResponseSchema.parse(answer)).toEqual(answer);
    expect(
      RunnerEnvironmentResponseSchema.safeParse({
        requestId: ID,
        variables: [{ name: 'ORCH_RUNNER_TOKEN', value: SECRET }],
      }).success,
    ).toBe(false);
  });

  it('has its error codes and statuses', () => {
    const body = {
      statusCode: 410,
      error: 'Gone',
      message: 'Session ended',
      code: 'session_closed',
    };
    expect(RunnerEnvironmentErrorSchema.parse(body)).toEqual({ ...body, requestId: null });
    expect(RUNNER_ENVIRONMENT_HTTP_STATUS.session_closed).toBe(410);
    expect(RUNNER_CAPABILITIES).toContain('environment');
  });
});
