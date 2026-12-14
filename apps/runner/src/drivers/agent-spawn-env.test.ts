// The environment each real driver hands to its agent process. The process
// is still spawned for real, but test/setup.ts turns any agent CLI into a
// path that does not exist (F24): no agent runs, the driver reports itself
// unavailable, and the recorded environment is the one the CLI would get.
import { randomUUID } from 'node:crypto';
import { mkdtemp, readlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../log.js';
import { geminiAcp } from './acp-agents.js';
import { AcpDriver } from './acp-driver.js';
import { DriverUnavailableError } from './agent-process.js';
import { ClaudeCodeDriver } from './claude-code-driver.js';
import { CodexDriver } from './codex-driver.js';

const { spawns } = vi.hoisted(() => ({
  spawns: [] as Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }>,
}));

vi.mock('./agent-process.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./agent-process.js')>();
  class RecordingAgentProcess extends actual.AgentProcess {
    constructor(
      command: string,
      args: string[],
      cwd: string,
      env: NodeJS.ProcessEnv,
      stopGraceMs?: number,
    ) {
      spawns.push({ command, args: [...args], env: { ...env } });
      super(command, args, cwd, env, stopGraceMs);
    }
  }
  return { ...actual, AgentProcess: RecordingAgentProcess };
});

// Dummy values: real credentials are never used in tests.
const CREDENTIAL = `dummy-agent-credential-${randomUUID()}`;
const STALE = `stale-container-token-${randomUUID()}`;
const RUNNER_ENV: NodeJS.ProcessEnv = {
  PATH: '/usr/bin:/bin',
  // What a sandbox created by an older server had in its environment.
  CLAUDE_CODE_OAUTH_TOKEN: STALE,
  ORCH_RUNNER_TOKEN: `runner-token-${randomUUID()}`,
  GITHUB_TOKEN: `github-token-${randomUUID()}`,
};

let dir: string;

beforeEach(async () => {
  spawns.length = 0;
  dir = await mkdtemp(join(tmpdir(), 'orch-spawn-env-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const context = (
  credential?: Record<string, string>,
  modelGateway?: { api: 'anthropic' | 'openai'; baseUrl: string },
) => ({
  sessionId: 's',
  workdir: dir,
  log: createLogger('silent'),
  // A project variable cannot redirect the agent away from the gateway.
  env: { ORCH_SESSION_ID: 's', ANTHROPIC_BASE_URL: 'https://elsewhere.invalid' },
  ...(credential === undefined ? {} : { credential }),
  ...(modelGateway === undefined ? {} : { modelGateway }),
});

const GATEWAY_TOKEN = `mgw_${'Q'.repeat(43)}`;

describe('agent process environment', () => {
  it('gemini-cli: the account key takes precedence over existing project keys', async () => {
    const driver = new AcpDriver(geminiAcp, dir);
    const env = { GEMINI_API_KEY: STALE, GOOGLE_API_KEY: STALE };
    await expect(driver.startSession({ ...context(), env })).rejects.toMatchObject({
      code: 'agent_credential_unavailable',
    });
    expect(spawns).toHaveLength(0);

    await expect(
      driver.startSession({
        ...context({ GEMINI_API_KEY: CREDENTIAL }),
        env,
      }),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns[0]?.env).toMatchObject({
      GEMINI_API_KEY: CREDENTIAL,
      GOOGLE_API_KEY: '',
    });
  });

  it('claude-code: the credential the server answered, never a token of the runner environment', async () => {
    const driver = new ClaudeCodeDriver({ env: RUNNER_ENV });
    await expect(
      driver.startSession(context({ CLAUDE_CODE_OAUTH_TOKEN: CREDENTIAL })),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    await expect(driver.startSession(context())).rejects.toBeInstanceOf(DriverUnavailableError);

    expect(spawns.map(({ command }) => command)).toEqual(['claude-agent-acp', 'claude-agent-acp']);
    const [withCredential, without] = spawns.map(({ env }) => env);
    expect(withCredential?.CLAUDE_CODE_OAUTH_TOKEN).toBe(CREDENTIAL);
    expect(withCredential?.ORCH_SESSION_ID).toBe('s');
    // No credential from the server: none at all, not the stale one.
    expect(without).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    for (const env of [withCredential, without]) {
      expect(JSON.stringify(env)).not.toContain(STALE);
      expect(env).not.toHaveProperty('ORCH_RUNNER_TOKEN');
      expect(env).not.toHaveProperty('GITHUB_TOKEN');
    }
  });

  it("claude-code: the agent account's credential volume as Claude Code's configuration directory", async () => {
    const driver = new ClaudeCodeDriver({
      env: { ...RUNNER_ENV, CLAUDE_CONFIG_DIR: '/home/agent/.claude' },
      configDir: '/agent-home',
    });
    await expect(driver.startSession(context())).rejects.toBeInstanceOf(DriverUnavailableError);
    const [env] = spawns.map((spawn) => spawn.env);
    expect(env?.CLAUDE_CONFIG_DIR).toBe('/agent-home');
    // A CLI sign-in: no credential variable, Claude Code reads its own files.
    expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
  });

  it("codex: the agent account's credential volume as CODEX_HOME, but not through the model gateway", async () => {
    const home = join(dir, 'agent-home');
    const driver = new CodexDriver(dir, { env: RUNNER_ENV, accountHome: home });
    await expect(driver.startSession(context())).rejects.toBeInstanceOf(DriverUnavailableError);
    // The default changed to an API key after the sandbox mounted the
    // sign-in's volume: the gateway session keeps to the sandbox's own home.
    await expect(
      driver.startSession(
        context(
          { OPENAI_API_KEY: GATEWAY_TOKEN },
          { api: 'openai', baseUrl: 'http://server:3000/api/model-gateway/openai/v1' },
        ),
      ),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns.map(({ env }) => env.CODEX_HOME)).toEqual([home, join(dir, 'codex-home')]);
  });

  it('codex: uses a private instruction home for new threads and preserves the login and legacy thread location', async () => {
    const accountHome = join(dir, 'agent-home');
    const home = join(dir, 'session', 'home');
    const driver = new CodexDriver(dir, { env: RUNNER_ENV, accountHome });
    const ctx = { ...context(), instructions: { home, markdown: 'Run the focused tests.' } };
    await expect(driver.startSession(ctx)).rejects.toBeInstanceOf(DriverUnavailableError);
    const codexHome = join(home, '.codex');
    expect(spawns[0]?.env).toMatchObject({ HOME: home, CODEX_HOME: codexHome });
    expect(await readlink(join(codexHome, 'auth.json'))).toBe(join(accountHome, 'auth.json'));

    const previous = {
      ...ctx,
      conversation: { id: 'legacy-thread', directory: dir, saveId: () => Promise.resolve() },
      instructions: { ...ctx.instructions, home: join(dir, 'legacy', 'home') },
    };
    await expect(driver.startSession(previous)).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns[1]?.env).toMatchObject({ CODEX_HOME: accountHome });

    await expect(
      driver.startSession({ ...ctx, conversation: previous.conversation }),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns[2]?.env).toMatchObject({ CODEX_HOME: codexHome });
    await expect(
      driver.startSession({
        ...context(
          { OPENAI_API_KEY: GATEWAY_TOKEN },
          { api: 'openai', baseUrl: 'http://server:3000/api/model-gateway/openai/v1' },
        ),
        instructions: ctx.instructions,
        conversation: previous.conversation,
      }),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns[3]?.env).toMatchObject({ CODEX_HOME: codexHome });
    await expect(readlink(join(codexHome, 'auth.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('codex: no credential by default, and whatever the server answers when it does', async () => {
    const driver = new CodexDriver(dir, { env: RUNNER_ENV, codexHome: join(dir, 'codex-home') });
    await expect(driver.startSession(context({}))).rejects.toBeInstanceOf(DriverUnavailableError);
    await expect(
      driver.startSession(context({ CODEX_API_KEY: CREDENTIAL })),
    ).rejects.toBeInstanceOf(DriverUnavailableError);

    expect(spawns.map(({ command }) => command)).toEqual(['codex', 'codex']);
    const [none, withCredential] = spawns.map(({ env }) => env);
    expect(none).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(none).not.toHaveProperty('CODEX_API_KEY');
    expect(withCredential?.CODEX_API_KEY).toBe(CREDENTIAL);
    for (const env of [none, withCredential]) {
      expect(JSON.stringify(env)).not.toContain(STALE);
      expect(env).not.toHaveProperty('ORCH_RUNNER_TOKEN');
    }
  });

  it('claude-code with the model gateway: the gateway token and URL, no subscription token', async () => {
    const driver = new ClaudeCodeDriver({ env: RUNNER_ENV });
    await expect(
      driver.startSession(
        context(
          { ANTHROPIC_AUTH_TOKEN: GATEWAY_TOKEN },
          { api: 'anthropic', baseUrl: 'http://server:3000/api/model-gateway/anthropic' },
        ),
      ),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    const env = spawns[0]?.env;
    expect(env?.ANTHROPIC_AUTH_TOKEN).toBe(GATEWAY_TOKEN);
    expect(env?.ANTHROPIC_BASE_URL).toBe('http://server:3000/api/model-gateway/anthropic');
    expect(env).not.toHaveProperty('CLAUDE_CODE_OAUTH_TOKEN');
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(JSON.stringify(env)).not.toContain(STALE);
  });

  it('codex with the model gateway: a provider for the gateway, given on the command line', async () => {
    const driver = new CodexDriver(dir, { env: RUNNER_ENV, codexHome: join(dir, 'codex-home') });
    await expect(
      driver.startSession(
        context(
          { OPENAI_API_KEY: GATEWAY_TOKEN },
          { api: 'openai', baseUrl: 'http://server:3000/api/model-gateway/openai/v1' },
        ),
      ),
    ).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns[0]?.args).toEqual([
      '-c',
      'model_provider="model_gateway"',
      '-c',
      'model_providers.model_gateway.name="Model gateway"',
      '-c',
      'model_providers.model_gateway.base_url="http://server:3000/api/model-gateway/openai/v1"',
      '-c',
      'model_providers.model_gateway.env_key="OPENAI_API_KEY"',
      '-c',
      'model_providers.model_gateway.wire_api="responses"',
      'app-server',
    ]);
    expect(spawns[0]?.env.OPENAI_API_KEY).toBe(GATEWAY_TOKEN);
    expect(JSON.stringify(spawns[0]?.args)).not.toContain(GATEWAY_TOKEN);

    // Without the gateway, Codex starts as before.
    spawns.length = 0;
    await expect(driver.startSession(context({}))).rejects.toBeInstanceOf(DriverUnavailableError);
    expect(spawns[0]?.args).toEqual(['app-server']);
  });
});
