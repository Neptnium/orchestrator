import { describe, expect, it } from 'vitest';
import {
  AGENT_ACCOUNT_ERROR_CODES,
  AGENT_ACCOUNT_ERROR_HTTP_STATUS,
  AGENT_CREDENTIAL_ENV_NAMES,
  AGENT_HOME_VOLUME_PREFIX,
  AGENT_LOGIN_STATUSES,
  AddAgentAccountRequestSchema,
  AgentAccountSchema,
  AgentLoginCodeSchema,
  AgentLoginSchema,
  agentAccountPath,
  agentLoginCancelPath,
  agentLoginCodePath,
  classifyAgentSecret,
  isAgentAccountAgent,
  isAgentLoginUrl,
  isFinishedAgentLogin,
  maskAgentSecret,
  RUNNER_AGENT_LOGIN_ERROR_CODES,
  RUNNER_AGENT_LOGIN_HTTP_STATUS,
  RunnerAgentLoginCodeResponseSchema,
  RunnerAgentLoginPromptSchema,
  RunnerAgentLoginResultSchema,
  runnerAgentLoginCodePath,
  runnerAgentLoginPromptPath,
  runnerAgentLoginResultPath,
  SANDBOX_CONTAINER_PREFIX,
} from './index.js';

const ID = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1';

/*
 * Dummy values in each vendor's format, built at run time so no source line
 * looks like a credential (the pre-commit hook refuses those). Real
 * credentials never appear in tests.
 */
const BODY = 'Dummy0Value1For2Tests3Only4abcdefghij';
const ANTHROPIC_KEY = ['sk', 'ant', `api03-${BODY}`].join('-');
const CLAUDE_TOKEN = ['sk', 'ant', `oat01-${BODY}`].join('-');
const OPENAI_KEY = ['sk', `proj-${BODY}`].join('-');

describe('pasted secrets', () => {
  it('recognises the two Claude formats and their variables', () => {
    expect(classifyAgentSecret('claude-code', ANTHROPIC_KEY)).toEqual({
      kind: 'api_key',
      variable: 'ANTHROPIC_API_KEY',
      prefix: ['sk', 'ant', 'api03-'].join('-'),
    });
    expect(classifyAgentSecret('claude-code', `  ${CLAUDE_TOKEN}\n`)).toEqual({
      kind: 'oauth_token',
      variable: 'CLAUDE_CODE_OAUTH_TOKEN',
      prefix: ['sk', 'ant', 'oat01-'].join('-'),
    });
  });

  it('recognises OpenAI keys for Codex, never an Anthropic key', () => {
    expect(classifyAgentSecret('codex', OPENAI_KEY)).toMatchObject({
      kind: 'api_key',
      variable: 'OPENAI_API_KEY',
    });
    expect(classifyAgentSecret('codex', `sk-${BODY}`)?.prefix).toBe('sk-');
    expect(classifyAgentSecret('codex', ANTHROPIC_KEY)).toBeNull();
    expect(classifyAgentSecret('codex', CLAUDE_TOKEN)).toBeNull();
    expect(classifyAgentSecret('claude-code', OPENAI_KEY)).toBeNull();
  });

  it('refuses anything else', () => {
    for (const text of [
      '',
      'password',
      `${ANTHROPIC_KEY} extra`,
      `${ANTHROPIC_KEY}\n${ANTHROPIC_KEY}`,
      ['sk', 'ant', 'api03-short'].join('-'),
      `sessionKey=${BODY}`,
      `${ANTHROPIC_KEY}${'a'.repeat(600)}`,
    ]) {
      expect(classifyAgentSecret('claude-code', text)).toBeNull();
    }
  });

  it('masks to the prefix and the last four characters', () => {
    const format = classifyAgentSecret('claude-code', ANTHROPIC_KEY);
    if (format === null) throw new Error('unrecognised');
    const hint = maskAgentSecret(format, ANTHROPIC_KEY);
    expect(hint).toBe(`${['sk', 'ant', 'api03-'].join('-')}…ghij`);
    expect(hint).not.toContain(BODY.slice(0, 8));
  });

  it('only every credential variable the protocol carries', () => {
    for (const [agent, text] of [
      ['claude-code', ANTHROPIC_KEY],
      ['claude-code', CLAUDE_TOKEN],
      ['codex', OPENAI_KEY],
    ] as const) {
      const variable = classifyAgentSecret(agent, text)?.variable;
      expect(AGENT_CREDENTIAL_ENV_NAMES).toContain(variable);
    }
  });
});

describe('sign-in addresses', () => {
  it("accepts the vendor's own sites over HTTPS", () => {
    expect(isAgentLoginUrl('claude-code', 'https://claude.com/cai/oauth/authorize?code=true')).toBe(
      true,
    );
    expect(isAgentLoginUrl('claude-code', 'https://claude.ai/oauth/authorize?x=1')).toBe(true);
    expect(isAgentLoginUrl('claude-code', 'https://platform.claude.com/oauth/authorize')).toBe(
      true,
    );
    expect(isAgentLoginUrl('codex', 'https://auth.openai.com/codex/device')).toBe(true);
  });

  it('refuses other sites, other schemes and look-alikes', () => {
    for (const [agent, url] of [
      ['claude-code', 'http://claude.ai/oauth/authorize'],
      ['claude-code', 'https://claude.ai.example.com/oauth'],
      ['claude-code', 'https://evilclaude.ai/oauth'],
      ['claude-code', 'https://user:pass@claude.ai/oauth'],
      ['claude-code', 'https://claude.ai:8443/oauth'],
      ['claude-code', 'https://auth.openai.com/codex/device'],
      ['codex', 'https://claude.ai/oauth/authorize'],
      ['codex', 'javascript:alert(1)'],
      ['codex', 'not a url'],
      ['codex', `https://auth.openai.com/${'a'.repeat(5000)}`],
    ] as const) {
      expect(isAgentLoginUrl(agent, url), url).toBe(false);
    }
  });
});

describe('sign-in schemas', () => {
  it('lists an account with a hint and no secret field', () => {
    const account = {
      id: ID,
      agent: 'claude-code',
      kind: 'api_key',
      label: 'Anthropic API key',
      hint: 'sk-…ghij',
      status: 'ready',
      isDefault: true,
      createdAt: '2026-12-13T09:00:00.000Z',
      updatedAt: '2026-12-13T09:00:00.000Z',
      lastSignInAt: null,
    };
    expect(AgentAccountSchema.parse(account)).toEqual(account);
    expect(AgentAccountSchema.safeParse({ ...account, secret: ANTHROPIC_KEY }).success).toBe(false);
    const signedIn = { ...account, kind: 'cli_login', hint: null, email: 'alex@example.com' };
    expect(AgentAccountSchema.parse(signedIn)).toEqual(signedIn);
  });

  it('reads a sign-in with its address and code', () => {
    const login = {
      id: ID,
      agent: 'codex',
      accountId: ID,
      status: 'waiting',
      url: 'https://auth.openai.com/codex/device',
      userCode: 'ABCD-1EFG2',
      needsCode: false,
      failure: null,
      createdAt: '2026-12-13T09:00:00.000Z',
      expiresAt: '2026-12-13T09:15:00.000Z',
      finishedAt: null,
    };
    expect(AgentLoginSchema.parse(login)).toEqual(login);
    expect(AgentLoginSchema.safeParse({ ...login, url: 'http://auth.openai.com' }).success).toBe(
      false,
    );
  });

  it('takes a pasted code as the page shows it', () => {
    expect(AgentLoginCodeSchema.parse('  abcDEF123_-xyz#state0987  ')).toBe(
      'abcDEF123_-xyz#state0987',
    );
    expect(AgentLoginCodeSchema.safeParse('short').success).toBe(false);
    expect(AgentLoginCodeSchema.safeParse('has a space inside').success).toBe(false);
  });

  it('adds a pasted secret with an optional label', () => {
    expect(
      AddAgentAccountRequestSchema.parse({ agent: 'codex', secret: OPENAI_KEY, label: ' Work ' }),
    ).toEqual({ agent: 'codex', secret: OPENAI_KEY, label: 'Work' });
    expect(
      AddAgentAccountRequestSchema.safeParse({ agent: 'fake', secret: OPENAI_KEY }).success,
    ).toBe(false);
    expect(
      AddAgentAccountRequestSchema.safeParse({
        agent: 'codex',
        secret: OPENAI_KEY,
        label: '\u0007',
      }).success,
    ).toBe(false);
  });

  it('tells finished sign-ins apart', () => {
    expect(AGENT_LOGIN_STATUSES.filter((status) => !isFinishedAgentLogin(status))).toEqual([
      'starting',
      'waiting',
      'verifying',
    ]);
  });

  it('carries the runner messages', () => {
    expect(
      RunnerAgentLoginPromptSchema.parse({ url: 'https://claude.ai/oauth', userCode: null }),
    ).toEqual({ url: 'https://claude.ai/oauth', userCode: null });
    expect(
      RunnerAgentLoginCodeResponseSchema.parse({ state: 'code', code: 'abcd#efgh1234' }),
    ).toEqual({ state: 'code', code: 'abcd#efgh1234' });
    expect(RunnerAgentLoginCodeResponseSchema.parse({ state: 'closed' })).toEqual({
      state: 'closed',
    });
    expect(
      RunnerAgentLoginResultSchema.parse({ outcome: 'failed', failure: 'code_rejected' }),
    ).toEqual({ outcome: 'failed', failure: 'code_rejected' });
    expect(RunnerAgentLoginResultSchema.safeParse({ outcome: 'failed' }).success).toBe(false);
  });

  it('accepts a CLI success with or without an email and rejects credential fields', () => {
    const legacy = { outcome: 'succeeded' };
    const identified = { ...legacy, email: 'alex@example.com' };
    expect(RunnerAgentLoginResultSchema.parse(legacy)).toEqual(legacy);
    expect(RunnerAgentLoginResultSchema.parse(identified)).toEqual(identified);
    expect(RunnerAgentLoginResultSchema.safeParse({ ...legacy, email: 'invalid' }).success).toBe(
      false,
    );
    expect(
      RunnerAgentLoginResultSchema.safeParse({ ...identified, token: 'fixture' }).success,
    ).toBe(false);
  });

  it('accepts a list marked incomplete, and nothing else under that name', () => {
    const models = [{ id: 'opus', label: 'Opus 5.5', isDefault: true, supportedEfforts: [] }];
    const incomplete = { outcome: 'succeeded', models, modelsIncomplete: true };
    expect(RunnerAgentLoginResultSchema.parse(incomplete)).toEqual(incomplete);
    // Absent means the whole list; `false` is not a second way to say it.
    expect(
      RunnerAgentLoginResultSchema.safeParse({ ...incomplete, modelsIncomplete: false }).success,
    ).toBe(false);
    expect(
      RunnerAgentLoginResultSchema.safeParse({
        outcome: 'failed',
        failure: 'cli_failed',
        modelsIncomplete: true,
      }).success,
    ).toBe(false);
  });

  it('accepts an optional nonempty catalog on success and projects only model fields', () => {
    const model = { id: 'sonnet', label: 'Sonnet', isDefault: true, supportedEfforts: [] };
    const catalog = [{ ...model, credential: 'fixture' }];
    expect(RunnerAgentLoginResultSchema.parse({ outcome: 'succeeded', models: catalog })).toEqual({
      outcome: 'succeeded',
      models: [model],
    });
    expect(
      RunnerAgentLoginResultSchema.safeParse({ outcome: 'succeeded', models: [] }).success,
    ).toBe(false);
    expect(
      RunnerAgentLoginResultSchema.safeParse({
        outcome: 'failed',
        failure: 'cli_failed',
        models: [model],
      }).success,
    ).toBe(false);
  });
});

describe('agent account routes', () => {
  it('builds paths from ids only', () => {
    expect(agentAccountPath(ID)).toBe(`/api/agent-accounts/${ID}`);
    expect(agentLoginCodePath(ID)).toBe(`/api/agent-accounts/logins/${ID}/code`);
    expect(agentLoginCancelPath(ID)).toBe(`/api/agent-accounts/logins/${ID}/cancel`);
    expect(runnerAgentLoginPromptPath(ID)).toBe(`/api/runner/agent-logins/${ID}/prompt`);
    expect(runnerAgentLoginCodePath(ID)).toBe(`/api/runner/agent-logins/${ID}/code`);
    expect(runnerAgentLoginResultPath(ID)).toBe(`/api/runner/agent-logins/${ID}/result`);
    expect(() => agentAccountPath('../x')).toThrow();
  });

  it('gives every error code a status', () => {
    for (const code of AGENT_ACCOUNT_ERROR_CODES) {
      expect(AGENT_ACCOUNT_ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
    }
    for (const code of RUNNER_AGENT_LOGIN_ERROR_CODES) {
      expect(RUNNER_AGENT_LOGIN_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
    }
  });

  it('names the credential volumes apart from sandboxes', () => {
    expect(AGENT_HOME_VOLUME_PREFIX.startsWith(SANDBOX_CONTAINER_PREFIX)).toBe(false);
    expect(isAgentAccountAgent('claude-code')).toBe(true);
    expect(isAgentAccountAgent('fake')).toBe(false);
  });
});
