import { execFileSync } from 'node:child_process';
// The runner's sign-in mode (docs/protocol.md, "Agent accounts"): it runs
// the CLI's own login with the account's volume as the CLI's home, reports
// only the address (and Codex's one-time code), relays the user's code once,
// and reports how the CLI ended. Always with a fake CLI: a real one never
// runs in tests (test/setup.ts).
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentLoginAgent, RunnerAgentLoginCodeResponse } from '@app/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AgentLoginConfig,
  type AgentLoginTimings,
  findLoginPrompt,
  loadAgentLoginConfig,
  runAgentLogin,
} from '../src/login/agent-login.js';
import { testLog } from './helpers.js';

const FAKE_CLI = fileURLToPath(new URL('./fixtures/fake-agent-login-cli.mjs', import.meta.url));
const TOKEN = 'test-sign-in-token-0123456789';
const CODE = 'fakeAuthCode0123#fakeState0123456789';
const CREDENTIAL = `dummy-credential-${randomUUID()}`;
const NOISE = `printed-by-the-cli-${randomUUID()}`;
const EMAIL = 'alex@example.com';
const FAST: AgentLoginTimings = { urlMs: 3000, verifyMs: 3000, pollMs: 50, deadlineMs: 20_000 };

/** A stand-in for the server's three sign-in routes. */
class FakeLoginServer {
  readonly bodies: string[] = [];
  readonly prompts: unknown[] = [];
  readonly results: unknown[] = [];
  /** What the code route answers next; `code` is handed out once. */
  code: RunnerAgentLoginCodeResponse = { state: 'waiting' };
  /** Answer 410 to every route from now on. */
  closed = false;
  private server: Server | null = null;

  async start(): Promise<string> {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port.toString()}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) =>
      this.server?.close(() => {
        resolve();
      }),
    );
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    this.bodies.push(body);
    const send = (status: number, json?: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(json === undefined ? undefined : JSON.stringify(json));
    };
    if (request.headers.authorization !== `Bearer ${TOKEN}`) {
      send(401, { code: 'unauthorized' });
      return;
    }
    if (this.closed) {
      send(410, { code: 'login_closed' });
      return;
    }
    const route = request.url?.split('/').at(-1);
    if (route === 'prompt') {
      this.prompts.push(JSON.parse(body));
      send(204);
      return;
    }
    if (route === 'code') {
      const answer = this.code;
      if (answer.state === 'code') this.code = { state: 'waiting' };
      send(200, answer);
      return;
    }
    if (route === 'result') {
      this.results.push(JSON.parse(body));
      send(204);
      return;
    }
    send(404);
  }
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

/** Starts a fake server and a home directory; returns a config for the fake CLI. */
async function setUp(
  agent: AgentLoginAgent,
): Promise<{ server: FakeLoginServer; config: AgentLoginConfig; home: string }> {
  const server = new FakeLoginServer();
  const url = await server.start();
  const home = await mkdtemp(join(tmpdir(), 'orch-agent-home-'));
  cleanup.push(() => server.stop());
  cleanup.push(() => rm(home, { recursive: true, force: true }));
  return {
    server,
    home,
    config: {
      serverUrl: url,
      loginId: randomUUID(),
      runnerToken: TOKEN,
      agent,
      agentHome: home,
      command: [process.execPath, FAKE_CLI],
    },
  };
}

/** The environment the runner hands the fake CLI. */
function cliEnv(mode: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    FAKE_LOGIN_MODE: mode,
    FAKE_LOGIN_CODE: CODE,
    FAKE_LOGIN_CREDENTIAL: CREDENTIAL,
    FAKE_LOGIN_NOISE: NOISE,
    ...extra,
  };
}

/** Everything the runner sent to the server, as one text. */
function sent(server: FakeLoginServer): string {
  return server.bodies.join('\n');
}

/** A fixture for the Codex metadata handshake, without any agent session. */
function codexIdentityCommand(account: unknown, models: unknown[] = []): string[] {
  const fixture = `
    const { createInterface } = require('node:readline');
    const { account, models } = JSON.parse(process.argv[1]);
    let initialized = false;
    createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      if (method === 'initialized') {
        initialized = true;
      } else if (method === 'initialize') {
        console.log(JSON.stringify({ id, result: {} }));
      } else if (method === 'account/read' && initialized && params.refreshToken === false) {
        console.log(JSON.stringify({ id, result: { account } }));
      } else if (method === 'model/list' && initialized && params.includeHidden === true) {
        console.log(JSON.stringify({
          id,
          result: params.cursor
            ? { data: models.slice(1) }
            : { data: models.slice(0, 1), nextCursor: models.length > 1 ? 'next' : null },
        }));
      } else {
        process.exit(1);
      }
    });
  `;
  return [process.execPath, '-e', fixture, JSON.stringify({ account, models })];
}

/**
 * A fixture for the model options of a new, empty Claude ACP session. It
 * never answers the request for the versions outside the picker.
 */
function claudeModelCommand(): string[] {
  const fixture = `
    const { createInterface } = require('node:readline');
    let initialized = false;
    createInterface({ input: process.stdin }).on('line', (line) => {
      const { id, method, params } = JSON.parse(line);
      let result;
      if (method === 'initialize') {
        initialized = true;
        result = { protocolVersion: params.protocolVersion };
      } else if (method === 'session/new' && initialized && params.mcpServers.length === 0) {
        result = JSON.parse(process.argv[1]);
      } else if (method === 'session/set_config_option' && params.configId === 'model') {
        // The adapter lists fast mode and Ultracode for the current model only:
        // here the default model has both, and no effort level.
        const [model, effort] = JSON.parse(process.argv[1]).configOptions;
        const toggle = (id) => ({
          type: 'select', id, category: id === 'fast' ? 'speed' : 'model_config', name: id,
          currentValue: 'off', options: [{ value: 'off', name: 'Off' }, { value: 'on', name: 'On' }],
        });
        result = { configOptions: [
          { ...model, currentValue: params.value },
          ...(params.value === 'default' ? [toggle('fast'), toggle('ultracode')] : [effort]),
        ] };
      } else if (method === '_providers/models') {
        return;
      } else {
        process.exit(1);
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  `;
  return [
    process.execPath,
    '-e',
    fixture,
    JSON.stringify({
      sessionId: 'metadata-session',
      credential: CREDENTIAL,
      configOptions: [
        {
          type: 'select',
          id: 'model',
          category: 'model',
          name: 'Model',
          currentValue: 'sonnet',
          options: [
            { value: 'default', name: 'Default model' },
            { value: 'sonnet', name: 'Claude Sonnet' },
          ],
        },
        {
          type: 'select',
          id: 'effort',
          category: 'thought_level',
          name: 'Effort',
          currentValue: 'high',
          options: [{ value: 'high', name: 'High' }],
        },
      ],
    }),
  ];
}

describe('sign-in mode', () => {
  it('signs Claude Code in: shows the address, relays the code once, reports success', async () => {
    const { server, config, home } = await setUp('claude-code');
    const identityCommand = [
      process.execPath,
      '-p',
      'process.argv[1]',
      JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        email: EMAIL,
        credential: CREDENTIAL,
      }),
    ];
    const run = runAgentLogin(
      { ...config, identityCommand, modelCommand: claudeModelCommand() },
      testLog,
      FAST,
      cliEnv('claude'),
    );
    // The user pastes the code once the address is shown.
    await expect.poll(() => server.prompts.length).toBe(1);
    expect(server.prompts[0]).toEqual({
      url: 'https://claude.com/cai/oauth/authorize?code=true&client_id=fake&state=fakeState0123456789',
      userCode: null,
    });
    server.code = { state: 'code', code: CODE };
    // The sign-in selects each row in its own session, so the account's
    // catalog says what every model takes before any session exists.
    const windows = { autoCompactWindows: ['200k', '500k', '1m'] };
    // A sign-in does not ask for the versions outside the picker: a refresh does.
    const result = {
      outcome: 'succeeded',
      email: EMAIL,
      modelsIncomplete: true,
      models: [
        {
          id: 'default',
          label: 'Default model',
          isDefault: true,
          supportedEfforts: [],
          supportedOptions: { fastMode: true, ultracode: true, ...windows },
        },
        {
          id: 'sonnet',
          label: 'Claude Sonnet',
          isDefault: false,
          supportedEfforts: ['high'],
          supportedOptions: { fastMode: false, ultracode: false, ...windows },
        },
      ],
    };
    await expect(run).resolves.toEqual(result);
    expect(server.results).toEqual([result]);
    // The CLI wrote its credential in its home; the runner never read or sent it.
    expect(await readFile(join(home, '.credentials.json'), 'utf8')).toContain(CREDENTIAL);
    expect(sent(server)).not.toContain(CREDENTIAL);
    expect(sent(server)).not.toContain(NOISE);
    expect(sent(server)).not.toContain('Paste code here');
  });

  it('succeeds close to its deadline although the adapter never answers the optional request', async () => {
    // The server ends a sign-in whose success was not reported in time: what
    // the picker does not need must not be waited for. Here the request for
    // the versions outside the picker would hang for 12 seconds, and the
    // sign-in has 4 in all.
    const { server, config } = await setUp('claude-code');
    const identityCommand = [
      process.execPath,
      '-p',
      'process.argv[1]',
      JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: EMAIL }),
    ];
    const started = performance.now();
    const run = runAgentLogin(
      { ...config, identityCommand, modelCommand: claudeModelCommand() },
      testLog,
      { ...FAST, deadlineMs: 4000 },
      cliEnv('claude'),
    );
    await expect.poll(() => server.prompts.length).toBe(1);
    server.code = { state: 'code', code: CODE };
    const result = await run;
    expect(result).toMatchObject({ outcome: 'succeeded', email: EMAIL, modelsIncomplete: true });
    if (result === 'closed' || result.outcome !== 'succeeded') throw new Error('Not signed in');
    expect(result.models?.map(({ id }) => id)).toEqual(['default', 'sonnet']);
    expect(server.results).toEqual([result]);
    expect(performance.now() - started).toBeLessThan(4000);
  });

  it('reports a code the CLI refuses', async () => {
    const { server, config, home } = await setUp('claude-code');
    const run = runAgentLogin(config, testLog, FAST, cliEnv('claude'));
    await expect.poll(() => server.prompts.length).toBe(1);
    server.code = { state: 'code', code: 'wrongCode0123#fakeState' };
    await expect(run).resolves.toEqual({ outcome: 'failed', failure: 'code_rejected' });
    expect(server.results).toEqual([{ outcome: 'failed', failure: 'code_rejected' }]);
    expect(existsSync(join(home, '.credentials.json'))).toBe(false);
  });

  it('gives up on a CLI that shows no address in time', async () => {
    const { server, config } = await setUp('claude-code');
    await expect(
      runAgentLogin(config, testLog, { ...FAST, urlMs: 300 }, cliEnv('silent')),
    ).resolves.toEqual({ outcome: 'failed', failure: 'no_login_url' });
    expect(server.prompts).toEqual([]);
  });

  it('never shows an address on another site', async () => {
    const { server, config } = await setUp('claude-code');
    await expect(
      runAgentLogin(config, testLog, { ...FAST, urlMs: 500 }, cliEnv('foreign')),
    ).resolves.toEqual({ outcome: 'failed', failure: 'no_login_url' });
    expect(server.prompts).toEqual([]);
    expect(sent(server)).not.toContain('example.com');
  });

  it('fails a CLI that does not finish once it got the code', async () => {
    const { server, config } = await setUp('claude-code');
    const run = runAgentLogin(config, testLog, { ...FAST, verifyMs: 300 }, cliEnv('hang'));
    await expect.poll(() => server.prompts.length).toBe(1);
    server.code = { state: 'code', code: CODE };
    await expect(run).resolves.toEqual({ outcome: 'failed', failure: 'code_rejected' });
  });

  it('stops the CLI when the server cancels the sign-in', async () => {
    const { server, config, home } = await setUp('claude-code');
    const run = runAgentLogin(config, testLog, FAST, cliEnv('claude'));
    await expect.poll(() => server.prompts.length).toBe(1);
    server.code = { state: 'closed' };
    await expect(run).resolves.toBe('closed');
    expect(server.results).toEqual([]);
    expect(existsSync(join(home, '.credentials.json'))).toBe(false);
  });

  it('stops the CLI when the sign-in ended before the address was reported', async () => {
    const { server, config } = await setUp('claude-code');
    server.closed = true;
    await expect(runAgentLogin(config, testLog, FAST, cliEnv('claude'))).resolves.toBe('closed');
  });

  it.each(['claude-code', 'codex'] as const)(
    'persists a %s credential rotated by catalog discovery for the next CLI start',
    async (agent) => {
      const { server, config, home } = await setUp(agent);
      const file = agent === 'claude-code' ? '.credentials.json' : 'auth.json';
      const rotated = `rotated-fixture-${randomUUID()}`;
      await writeFile(join(home, file), CREDENTIAL);
      server.code = { state: 'probe', token: null };
      const child = (
        expected: string,
        replacement: string | null,
        protocol: 'status' | 'acp' | 'codex' | 'native',
      ) => [
        process.execPath,
        '-e',
        `
          const fs = require('node:fs');
          const path = require('node:path');
          const { file, expected, replacement, protocol } = JSON.parse(process.argv[1]);
          const home = process.env.CLAUDE_CONFIG_DIR ?? process.env.CODEX_HOME;
          const credential = path.join(home, file);
          if (fs.readFileSync(credential, 'utf8') !== expected) process.exit(1);
          if (protocol === 'status') {
            console.log(JSON.stringify({ loggedIn: true }));
          } else {
            require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
              const { id, method, params, type, request_id, request } = JSON.parse(line);
              if (protocol === 'native') {
                if (type !== 'control_request' || request.subtype !== 'list_models') process.exit(1);
                if (replacement !== null) fs.writeFileSync(credential, replacement);
                console.log(JSON.stringify({ type: 'control_response', response: {
                  subtype: 'success', request_id, response: {
                    models: [{ value: 'extra', displayName: 'Extra model', supportedEffortLevels: ['high'] }],
                  },
                }}));
                return;
              }
              let result;
              if (method === 'initialized') return;
              if (method === 'initialize') result = { protocolVersion: params?.protocolVersion };
              else if (method === 'account/read') result = { account: { type: 'chatgpt' } };
              else if (method === 'thread/start') result = { thread: { id: 'fixture' } };
              else if (method === 'model/list' || method === 'session/new') {
                if (replacement !== null) fs.writeFileSync(credential, replacement);
                result = method === 'model/list' ? { data: [{
                  model: 'test-model', displayName: 'Test model', hidden: false, isDefault: true,
                  supportedReasoningEfforts: [], defaultReasoningEffort: 'high',
                }] } : { sessionId: 'fixture', configOptions: [{
                  type: 'select', id: 'model', category: 'model', name: 'Model', currentValue: 'default',
                  options: [{ value: 'default', name: 'Default model' }],
                }] };
              } else process.exit(1);
              console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
            });
          }
        `,
        JSON.stringify({ file, expected, replacement, protocol }),
      ];
      const discovered = await runAgentLogin(
        {
          ...config,
          probe: 'cli_login',
          identityCommand:
            agent === 'claude-code'
              ? child(CREDENTIAL, null, 'status')
              : child(CREDENTIAL, rotated, 'codex'),
          ...(agent === 'claude-code'
            ? {
                modelCommand: child(CREDENTIAL, null, 'acp'),
                fullModelCommand: child(CREDENTIAL, rotated, 'native'),
              }
            : {}),
        },
        testLog,
        FAST,
        cliEnv(agent),
      );
      if (discovered === 'closed' || discovered.outcome !== 'succeeded')
        throw new Error('Probe did not succeed');
      if (agent === 'claude-code') {
        expect(discovered.models?.map(({ id, featured }) => [id, featured])).toEqual([
          ['default', true],
          ['extra', false],
        ]);
      }
      expect(await readFile(join(home, file), 'utf8')).toBe(rotated);
      const [, ...args] = child(rotated, null, agent === 'claude-code' ? 'acp' : 'codex');
      const started = execFileSync(process.execPath, args, {
        encoding: 'utf8',
        timeout: 5000,
        env: cliEnv(
          agent,
          agent === 'claude-code' ? { CLAUDE_CONFIG_DIR: home } : { CODEX_HOME: home },
        ),
        input:
          JSON.stringify({
            id: 1,
            method: agent === 'claude-code' ? 'session/new' : 'thread/start',
            params: {},
          }) + '\n',
      });
      expect(started).toContain(
        agent === 'claude-code' ? '"sessionId":"fixture"' : '"thread":{"id":"fixture"}',
      );
      expect(server.prompts).toEqual([]);
      expect(sent(server)).not.toContain(CREDENTIAL);
      expect(sent(server)).not.toContain(rotated);
    },
  );

  it('reports a signed-out probe without attempting interactive login', async () => {
    const { server, config, home } = await setUp('codex');
    await writeFile(join(home, 'auth.json'), CREDENTIAL);
    server.code = { state: 'probe', token: null };
    const result = await runAgentLogin(
      { ...config, probe: 'cli_login', identityCommand: codexIdentityCommand(null) },
      testLog,
      FAST,
      cliEnv('codex'),
    );
    expect(result).toEqual({ outcome: 'failed', failure: 'probe_signed_out' });
    expect(server.prompts).toEqual([]);
  });

  it('signs Codex in with a device code and its own credential file', async () => {
    const { server, config, home } = await setUp('codex');
    const model = {
      model: 'codex-fixture',
      displayName: 'Codex fixture',
      hidden: false,
      isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
      defaultReasoningEffort: 'high',
      credential: CREDENTIAL,
    };
    const identityCommand = codexIdentityCommand(
      { type: 'chatgpt', email: EMAIL, credential: CREDENTIAL },
      [
        { ...model, model: 'hidden', displayName: 'Older model', hidden: true, isDefault: false },
        model,
      ],
    );
    const result = {
      outcome: 'succeeded',
      email: EMAIL,
      models: [
        {
          id: 'hidden',
          label: 'Older model',
          isDefault: false,
          featured: false,
          supportedEfforts: ['high'],
          // `model/list` says it for every model: no `priority` tier here.
          supportedOptions: { fastMode: false },
        },
        {
          id: 'codex-fixture',
          label: 'Codex fixture',
          featured: true,
          isDefault: true,
          supportedEfforts: ['high'],
          supportedOptions: { fastMode: false },
        },
      ],
    };
    await expect(
      runAgentLogin({ ...config, identityCommand }, testLog, FAST, cliEnv('codex')),
    ).resolves.toEqual(result);
    expect(server.results).toEqual([result]);
    expect(server.prompts).toEqual([
      { url: 'https://auth.openai.com/codex/device', userCode: 'FAKE-C0DE1' },
    ]);
    expect(await readFile(join(home, 'auth.json'), 'utf8')).toContain(CREDENTIAL);
    // Codex keeps its credentials in a file: there is no keyring in a container.
    expect(await readFile(join(home, 'config.toml'), 'utf8')).toBe(
      'cli_auth_credentials_store = "file"\n',
    );
    expect(sent(server)).not.toContain(CREDENTIAL);
  });

  it.each([
    { type: 'chatgpt', email: null },
    { type: 'apiKey', email: EMAIL },
  ])(
    'reports success without an identity for a Codex account of type $type when no email qualifies',
    async (account) => {
      const { server, config } = await setUp('codex');
      const identityCommand = codexIdentityCommand({ ...account, credential: CREDENTIAL });
      await expect(
        runAgentLogin({ ...config, identityCommand }, testLog, FAST, cliEnv('codex')),
      ).resolves.toEqual({ outcome: 'succeeded' });
      expect(server.results).toEqual([{ outcome: 'succeeded' }]);
      expect(sent(server)).not.toContain(CREDENTIAL);
    },
  );

  it('reports a Codex device code that was refused', async () => {
    const { server, config } = await setUp('codex');
    await expect(runAgentLogin(config, testLog, FAST, cliEnv('codex-refuse'))).resolves.toEqual({
      outcome: 'failed',
      failure: 'cli_failed',
    });
    expect(server.prompts).toHaveLength(1);
  });

  it('reports a CLI that is not installed, and never starts a real one', async () => {
    for (const agent of ['claude-code', 'codex'] as const) {
      const { server, config } = await setUp(agent);
      // The real recipes (`script … claude auth login`, `codex login`): the
      // test setup turns them into a path that does not exist.
      const { command: _fake, ...real } = config;
      await expect(runAgentLogin(real, testLog, FAST, cliEnv('claude'))).resolves.toEqual({
        outcome: 'failed',
        failure: 'cli_unavailable',
      });
      expect(server.results).toEqual([{ outcome: 'failed', failure: 'cli_unavailable' }]);
    }
  });
});

describe('finding the sign-in address', () => {
  const url = 'https://claude.com/cai/oauth/authorize?code=true&state=abc';

  it('waits for the end of the line', () => {
    expect(findLoginPrompt('claude-code', `Open ${url}`)).toBeNull();
    expect(findLoginPrompt('claude-code', `Open ${url}\n`)).toEqual({ url, userCode: null });
  });

  it('reads through terminal colours and hyperlinks', () => {
    expect(findLoginPrompt('claude-code', `\u001b[2K\u001b[36m${url}\u001b[39m\r\n`)).toEqual({
      url,
      userCode: null,
    });
    expect(
      findLoginPrompt('claude-code', `\u001b]8;;${url}\u0007Sign in\u001b]8;;\u0007\n`),
    ).toEqual({ url, userCode: null });
  });

  it("takes the vendor's own address only, and Codex's code printed after it", () => {
    expect(findLoginPrompt('claude-code', 'see https://docs.example.com/x\n')).toBeNull();
    expect(
      findLoginPrompt(
        'codex',
        'CODE-AAAA1 https://auth.openai.com/codex/device\nthen ABCD-12345\n',
      ),
    ).toEqual({ url: 'https://auth.openai.com/codex/device', userCode: 'ABCD-12345' });
    expect(findLoginPrompt('codex', 'https://auth.openai.com/codex/device\n')).toBeNull();
  });
});

describe('sign-in configuration', () => {
  it('uses a probe mode that legacy sign-in runners reject', () => {
    const env = {
      ORCH_AGENT_LOGIN: 'probe:codex',
      ORCH_AGENT_CATALOG_PROBE: 'cli_login',
      ORCH_RUNNER_TOKEN: TOKEN,
      ORCH_SANDBOX_ID: randomUUID(),
      ORCH_SERVER_URL: 'http://localhost:3000',
    };
    expect(loadAgentLoginConfig(env)).toMatchObject({ agent: 'codex', probe: 'cli_login' });
    expect(() => loadAgentLoginConfig({ ...env, ORCH_AGENT_CATALOG_PROBE: undefined })).toThrow();
    expect(() => loadAgentLoginConfig({ ...env, ORCH_AGENT_LOGIN: 'codex' })).toThrow();
  });

  const env = {
    ORCH_AGENT_LOGIN: 'claude-code',
    ORCH_SANDBOX_ID: randomUUID(),
    ORCH_RUNNER_TOKEN: TOKEN,
    ORCH_SERVER_URL: 'ws://server:3000/',
  };

  it('reads the environment', () => {
    expect(loadAgentLoginConfig(env)).toEqual({
      serverUrl: 'http://server:3000',
      loginId: env.ORCH_SANDBOX_ID,
      runnerToken: TOKEN,
      agent: 'claude-code',
      agentHome: '/agent-home',
    });
  });

  it('names what is wrong without quoting a value', () => {
    expect(() => loadAgentLoginConfig({ ...env, ORCH_RUNNER_TOKEN: '' })).toThrow(
      'ORCH_RUNNER_TOKEN is required',
    );
    expect(() => loadAgentLoginConfig({ ...env, ORCH_AGENT_LOGIN: 'fake' })).toThrow(
      'ORCH_AGENT_LOGIN must be claude-code or codex',
    );
    expect(() => loadAgentLoginConfig({ ...env, ORCH_SERVER_URL: `x${TOKEN}` })).not.toThrow(
      new RegExp(TOKEN),
    );
  });
});
