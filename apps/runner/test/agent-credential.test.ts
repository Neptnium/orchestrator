// The agent credential through the runner: asked from the (fake) server's
// route when the agent starts, handed to the agent's driver only. Git (and
// the credential helper it runs), Setup, Cleanup and a command cue are real
// processes that record their environment; none of them, the session's
// store, a log line or an event ever holds the credential.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentCredentialAad,
  MAX_AGENT_CREDENTIAL_ATTEMPTS,
  type RunnerCommand,
  type RunnerScriptStep,
} from '@app/protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DriverFactory } from '../src/drivers/registry.js';
import {
  openAgentCredential,
  parseAgentCredentialKey,
} from '../src/environment/agent-credential.js';
import { createLogger } from '../src/log.js';
import { secrets } from '../src/secrets.js';
import { GitHost } from './git-host.js';
import { filesContaining, filesUnder, issuingHandler, useGitHostEnv } from './git-support.js';
import type { CredentialAnswer } from './fake-server.js';
import {
  attachCommand,
  delay,
  fakeOnlyDriverFactory,
  Harness,
  permissionCommand,
  promptCommand,
  waitFor,
} from './helpers.js';
import { sealForTest, sealTestVector, testSandboxKey } from './seal-agent-credential.js';

// A dummy value: real credentials are never used in tests.
const CREDENTIAL = `dummy-claude-token-${randomUUID()}`;

// On a loaded machine (a merge gate next to other builds) the runner takes
// seconds where it takes milliseconds alone: the waits of the restart test
// are bounded by this, not by waitFor's 10 s, and the tests by twice it.
const LOADED_MACHINE_MS = 60_000;

let host: GitHost;
let h: Harness;
let sessionId: string;
/** Where the child processes record their environment (outside the runner's data). */
let dumps: string;

beforeAll(async () => {
  host = await GitHost.start();
});

afterAll(async () => {
  await host.close();
});

beforeEach(async () => {
  h = await Harness.create();
  sessionId = randomUUID();
  dumps = await mkdtemp(join(tmpdir(), 'orch-agent-credential-'));
  h.storage.credentialHandler = issuingHandler(host);
  h.storage.environmentHandler = (_session, { requestId }) => ({
    status: 200,
    body: { requestId, variables: [] },
  });
  // Every git the runner starts (and the credential helper git starts)
  // goes through this wrapper, which records its environment.
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = join(dumps, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\nenv >> '${join(dumps, 'git.env')}'\nexec '${realGit}' "$@"\n`,
    { mode: 0o755 },
  );
  useGitHostEnv(host);
  vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? ''}`);
});

afterEach(async () => {
  await h.cleanup();
  vi.unstubAllEnvs();
  await rm(dumps, { recursive: true, force: true });
});

function answer(status: number, body: object): () => CredentialAnswer {
  return () => ({ status, body });
}

function serveCredential(value = CREDENTIAL): void {
  h.storage.agentCredentialHandler = (session, { requestId }) =>
    h.sealedCredential(session, requestId, [{ name: 'CLAUDE_CODE_OAUTH_TOKEN', value }]);
}

const dumpStep = (name: string): RunnerScriptStep => ({
  title: name,
  command: `env > '${join(dumps, `${name}.env`)}'`,
  timeLimitMinutes: 1,
});

function cue(command: string): Extract<RunnerCommand, { kind: 'session.run_script' }> {
  return {
    sessionId,
    commandId: randomUUID(),
    kind: 'session.run_script',
    cueId: randomUUID(),
    title: 'Record the environment',
    command,
    timeLimitMinutes: 1,
  };
}

/**
 * Sends a command cue and waits until the runner takes it. A restarted runner
 * answers "Session is not ready" until its agent has started, which comes a
 * moment after the driver's start the test can see (seconds later on a loaded
 * machine): the cue is sent again then, as a user would.
 *
 * @returns The command id of the cue the runner took.
 */
async function sendCueWhenReady(command: string): Promise<string> {
  const deadline = Date.now() + LOADED_MACHINE_MS;
  for (;;) {
    const sent = cue(command);
    h.server.sendCommand(sent);
    const answered = () => h.storage.commands.get(sent.commandId);
    await waitFor(() => answered()?.status !== 'pending', 'the cue answer', LOADED_MACHINE_MS);
    const record = answered();
    if (record?.status === 'acked') return sent.commandId;
    if (record?.rejectMessage !== 'Session is not ready' || Date.now() > deadline) {
      throw new Error(`The cue was rejected: ${record?.rejectMessage ?? 'unknown'}`);
    }
    await delay(50);
  }
}

/** A driver factory that records what each start received, then runs the fake agent. */
function recordingFactory(
  starts: Array<{ credential: unknown; env: unknown; modelGateway?: unknown }>,
): DriverFactory {
  return (id, options) => ({
    id,
    startSession(ctx) {
      starts.push({ credential: ctx.credential, env: ctx.env, modelGateway: ctx.modelGateway });
      return fakeOnlyDriverFactory('fake', options).startSession(ctx);
    },
  });
}

describe('agent credential', { timeout: 2 * LOADED_MACHINE_MS }, () => {
  it('hands it to the agent at every start and to no other process, file, log or event', async () => {
    serveCredential();
    const repo = `acme/${randomUUID()}`;
    await host.createRepo(repo);
    const starts: Array<{ credential: unknown; env: unknown }> = [];
    const log: string[] = [];
    const options = {
      driverFactory: recordingFactory(starts),
      log: createLogger('debug', (line) => log.push(line)),
    };
    const first = await h.startRunner(options);
    h.server.sendCommand({
      ...attachCommand(sessionId, { repoUrl: host.url(repo), driver: 'claude-code' }),
      scripts: { setup: [dumpStep('setup')], cleanup: [dumpStep('cleanup')] },
    });
    await h.nth(sessionId, 'session.ready', 1, LOADED_MACHINE_MS);
    expect(starts).toHaveLength(1);
    expect(starts[0]?.credential).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: CREDENTIAL });
    expect(JSON.stringify(starts[0]?.env)).not.toContain(CREDENTIAL);
    expect(h.storage.agentCredentialRequests).toHaveLength(1);
    expect(h.storage.agentCredentialRequests[0]).toMatchObject({ sessionId, authorized: true });
    // Registered for redaction as soon as it arrived; never in the runner's environment.
    expect(secrets.redact(`token ${CREDENTIAL}`)).toBe('token [redacted]');
    expect(Object.values(process.env)).not.toContain(CREDENTIAL);

    // Nothing kept it on disk: a restarted runner asks again.
    await h.stopRunner(first);
    const second = await h.startRunner(options);
    await waitFor(() => starts.length === 2, 'second agent start', LOADED_MACHINE_MS);
    expect(starts[1]?.credential).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: CREDENTIAL });
    expect(h.storage.agentCredentialRequests).toHaveLength(2);

    const cueCommand = await sendCueWhenReady(`env > '${join(dumps, 'cue.env')}'`);
    const cueStarted = () =>
      h.storage
        .ofType(sessionId, 'script.started')
        .find(
          ({ payload: { origin } }) => origin.kind === 'cue' && origin.commandId === cueCommand,
        );
    await waitFor(() => cueStarted() !== undefined, 'cue started', LOADED_MACHINE_MS);
    const cueRun = cueStarted()?.payload.runId;
    await waitFor(
      () =>
        h.storage
          .ofType(sessionId, 'script.finished')
          .some(({ payload }) => payload.runId === cueRun && payload.outcome === 'succeeded'),
      'cue finished',
      LOADED_MACHINE_MS,
    );
    h.server.sendCommand({
      sessionId,
      commandId: randomUUID(),
      kind: 'session.detach',
      reason: 'stopped',
    });
    await h.nth(sessionId, 'session.detached', 1, LOADED_MACHINE_MS);
    // Scanned once the runner wrote everything it would.
    await h.stopRunner(second);

    // Git cloned through the credential helper; Setup, the cue and Cleanup ran.
    expect(h.storage.credentialRequests.length).toBeGreaterThan(0);
    const recorded = (await filesUnder(dumps)).map((file) => file.slice(dumps.length + 1)).sort();
    expect(recorded).toEqual(['bin/git', 'cleanup.env', 'cue.env', 'git.env', 'setup.env']);
    expect(await readFile(join(dumps, 'git.env'), 'utf8')).toContain('GIT_CONFIG_GLOBAL=');
    for (const name of ['setup', 'cue', 'cleanup']) {
      expect(await readFile(join(dumps, `${name}.env`), 'utf8')).toContain('PATH=');
    }
    // Neither the credential nor the key that opens it.
    const key = h.credentialKey.privateKey;
    expect(await filesContaining(dumps, [CREDENTIAL, key])).toEqual([]);
    expect(Object.values(process.env)).not.toContain(key);
    // The session's store, state and workspace.
    expect((await filesUnder(h.dataDir)).length).toBeGreaterThan(0);
    expect(await filesContaining(h.dataDir, [CREDENTIAL, key])).toEqual([]);
    const events = JSON.stringify(h.storage.list(sessionId));
    expect(events).not.toContain(CREDENTIAL);
    expect(events).not.toContain('[redacted]');
    const lines = log.join('\n');
    expect(lines).toContain('Agent driver started');
    expect(lines).not.toContain(CREDENTIAL);
    expect(lines).not.toContain(key);
    expect(lines).not.toContain('[redacted]');
  });

  it('is registered for redaction before Setup output is captured', async () => {
    // A Setup step can reach the route itself (the sandbox user can read the
    // runner token from the container's first process); its output must not
    // put the credential in the runner's buffer.
    const credential = `dummy-claude-token-${randomUUID()}`;
    serveCredential(credential);
    const obtained = join(dumps, 'obtained');
    await writeFile(obtained, credential);
    const runner = await h.startRunner();
    h.server.sendCommand({
      ...attachCommand(sessionId),
      scripts: {
        setup: [{ title: 'Print', command: `cat '${obtained}'`, timeLimitMinutes: 1 }],
        cleanup: [],
      },
    });
    const finished = await h.nth(sessionId, 'script.finished');
    expect(finished.payload).toMatchObject({ outcome: 'succeeded', output: '[redacted]' });
    await h.nth(sessionId, 'session.ready');
    // Scanned once the runner wrote everything it would.
    await h.stopRunner(runner);
    expect(await filesContaining(h.dataDir, [credential])).toEqual([]);
  });

  it('points the agent at the model gateway of its own server with a gateway credential', async () => {
    // A dummy gateway token: the format the server issues, random value.
    const token = `mgw_${Buffer.from(randomUUID().replaceAll('-', '')).toString('base64url').slice(0, 43)}`;
    h.storage.agentCredentialHandler = (session, { requestId }) =>
      h.sealedCredential(session, requestId, [{ name: 'ANTHROPIC_AUTH_TOKEN', value: token }], {
        api: 'anthropic',
      });
    const starts: Array<{ credential: unknown; env: unknown; modelGateway?: unknown }> = [];
    const runner = await h.startRunner({ driverFactory: recordingFactory(starts) });
    await h.attach(sessionId, { driver: 'claude-code' });
    expect(starts).toHaveLength(1);
    expect(starts[0]?.credential).toEqual({ ANTHROPIC_AUTH_TOKEN: token });
    // The runner's own server, over HTTP: the agent reaches the server its runner does.
    const gateway = starts[0]?.modelGateway as { api: string; baseUrl: string } | undefined;
    expect(gateway?.api).toBe('anthropic');
    expect(gateway?.baseUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+(\/[^/]+)*\/api\/model-gateway\/anthropic$/,
    );
    expect(JSON.stringify(starts[0]?.env)).not.toContain(token);
    expect(secrets.redact(`token ${token}`)).toBe('token [redacted]');
    h.server.sendCommand(promptCommand(sessionId));
    const permission = await h.nth(sessionId, 'permission.requested');
    h.server.sendCommand(permissionCommand(sessionId, permission.payload.requestId, 'allow'));
    const completed = await h.nth(sessionId, 'turn.completed');
    expect(completed.payload.usageSource).toBe('gateway');
    expect(completed.payload.usage?.outputTokens).toBeGreaterThan(0);
    await h.stopRunner(runner);
    expect(await filesContaining(h.dataDir, [token])).toEqual([]);
    expect(JSON.stringify(h.storage.list(sessionId))).not.toContain(token);
  });

  it('asks again after Setup for a gateway token, which may have gone idle meanwhile', async () => {
    let issued = 0;
    const tokens: string[] = [];
    h.storage.agentCredentialHandler = (session, { requestId }) => {
      issued += 1;
      // A dummy gateway token per request, as the server issues them.
      const token = `mgw_${String(issued).padStart(43, 'A')}`;
      tokens.push(token);
      return h.sealedCredential(
        session,
        requestId,
        [{ name: 'ANTHROPIC_AUTH_TOKEN', value: token }],
        {
          api: 'anthropic',
        },
      );
    };
    const starts: Array<{ credential: unknown; env: unknown; modelGateway?: unknown }> = [];
    await h.startRunner({ driverFactory: recordingFactory(starts) });
    h.server.sendCommand({
      ...attachCommand(sessionId, { driver: 'claude-code' }),
      scripts: { setup: [dumpStep('setup')], cleanup: [] },
    });
    await h.nth(sessionId, 'session.ready', 1, LOADED_MACHINE_MS);
    // Once before Setup (its output is redacted), once after it, for the driver.
    expect(h.storage.agentCredentialRequests).toHaveLength(2);
    expect(starts.map(({ credential }) => credential)).toEqual([
      { ANTHROPIC_AUTH_TOKEN: tokens[1] },
    ]);
  });

  it('starts an agent whose driver needs no credential', async () => {
    const starts: Array<{ credential: unknown; env: unknown }> = [];
    await h.startRunner({ driverFactory: recordingFactory(starts) });
    await h.attach(sessionId, { driver: 'codex' });
    expect(starts.map(({ credential }) => credential)).toEqual([{}]);
    expect(h.storage.agentCredentialRequests).toHaveLength(1);
    expect(h.storage.ofType(sessionId, 'agent.error')).toEqual([]);
  });

  it('starts the agent without credential on a server older than the route', async () => {
    h.storage.agentCredentialHandler = (_session, _body) => ({
      status: 404,
      body: {
        statusCode: 404,
        message: `Cannot POST /api/runner/sessions/${sessionId}/agent-credential`,
        error: 'Not Found',
      },
    });
    const starts: Array<{ credential: unknown; env: unknown }> = [];
    await h.startRunner({ driverFactory: recordingFactory(starts) });
    await h.attach(sessionId);
    expect(starts.map(({ credential }) => credential)).toEqual([{}]);
    expect(h.storage.agentCredentialRequests).toHaveLength(1);
  });

  it('fails the session with the server reason when no credential is configured', async () => {
    const message = 'CLAUDE_CODE_OAUTH_TOKEN is not configured on the server';
    h.storage.agentCredentialHandler = (_session, { requestId }) => ({
      status: 409,
      body: { statusCode: 409, error: 'Conflict', message, code: 'not_configured', requestId },
    });
    const factory = vi.fn(fakeOnlyDriverFactory);
    await h.startRunner({ driverFactory: factory });
    h.server.sendCommand(attachCommand(sessionId, { driver: 'claude-code' }));
    expect((await h.nth(sessionId, 'agent.error')).payload).toEqual({
      turnId: null,
      code: 'agent_credential_missing',
      fatal: true,
      message,
    });
    // Asked once, and the agent never started.
    expect(h.storage.agentCredentialRequests).toHaveLength(1);
    expect(factory).not.toHaveBeenCalled();
    expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(0);
  });

  it('does not ask again after a refusal for another session', async () => {
    h.storage.agentCredentialHandler = answer(404, {
      statusCode: 404,
      error: 'Not Found',
      message: 'No such session for this runner',
      code: 'not_found',
      requestId: null,
    });
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId));
    const failure = await h.nth(sessionId, 'agent.error');
    expect(failure.payload).toMatchObject({ code: 'agent_credential_unavailable', fatal: true });
    expect(failure.payload.message).toContain('not_found');
    expect(h.storage.agentCredentialRequests).toHaveLength(1);
  });

  it('asks again after a server error, then fails the session', async () => {
    h.storage.agentCredentialHandler = answer(500, {
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'The agent credential cannot be read now; ask again',
      code: 'internal',
      requestId: null,
    });
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId));
    expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
      code: 'agent_credential_unavailable',
      fatal: true,
      message: 'Could not get the agent credential from the server',
    });
    const requests = h.storage.agentCredentialRequests;
    expect(requests).toHaveLength(MAX_AGENT_CREDENTIAL_ATTEMPTS);
    expect(new Set(requests.map(({ body }) => body.requestId)).size).toBe(
      MAX_AGENT_CREDENTIAL_ATTEMPTS,
    );
    expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(0);
  });

  it('fails the session at the startup deadline when the server never answers', async () => {
    h.storage.agentCredentialHandler = () => new Promise<CredentialAnswer>(() => undefined);
    await h.startRunner({ config: { agentStartupTimeoutMs: 300 } });
    h.server.sendCommand(attachCommand(sessionId, { driver: 'claude-code' }));
    expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
      code: 'agent_credential_unavailable',
      fatal: true,
    });
    expect(h.storage.ofType(sessionId, 'session.ready')).toHaveLength(0);
  });

  it('fails the session when the answer was sealed to another sandbox', async () => {
    const foreign = testSandboxKey();
    h.storage.agentCredentialHandler = (session, { requestId }) => ({
      status: 200,
      body: {
        requestId,
        sealed: sealForTest(foreign.publicKey, session, requestId, [
          { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: CREDENTIAL },
        ]),
      },
    });
    const factory = vi.fn(fakeOnlyDriverFactory);
    await h.startRunner({ driverFactory: factory });
    h.server.sendCommand(attachCommand(sessionId));
    expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
      code: 'agent_credential_unavailable',
      fatal: true,
    });
    expect(h.storage.agentCredentialRequests).toHaveLength(MAX_AGENT_CREDENTIAL_ATTEMPTS);
    expect(factory).not.toHaveBeenCalled();
  });

  it('cannot open a credential without a sandbox key, and needs none for no credential', async () => {
    serveCredential();
    await h.startRunner({ config: { agentCredentialKey: undefined } });
    h.server.sendCommand(attachCommand(sessionId));
    expect((await h.nth(sessionId, 'agent.error')).payload).toMatchObject({
      code: 'agent_credential_unavailable',
      fatal: true,
      message: 'This sandbox has no key to open the agent credential; restart the session',
    });
    expect(h.storage.agentCredentialRequests).toHaveLength(1);

    const other = randomUUID();
    h.storage.agentCredentialHandler = undefined;
    h.server.sendCommand(attachCommand(other));
    await h.nth(other, 'session.ready');
  });

  it('reports a sandbox the server has no key for', async () => {
    const message = 'This sandbox has no key to receive the agent credential; restart the session';
    h.storage.agentCredentialHandler = answer(409, {
      statusCode: 409,
      error: 'Conflict',
      message,
      code: 'no_sandbox_key',
      requestId: null,
    });
    await h.startRunner();
    h.server.sendCommand(attachCommand(sessionId));
    const failure = await h.nth(sessionId, 'agent.error');
    expect(failure.payload).toMatchObject({ code: 'agent_credential_unavailable', fatal: true });
    expect(failure.payload.message).toContain(message);
    expect(h.storage.agentCredentialRequests).toHaveLength(1);
  });
});

describe('agent credential sealing', () => {
  const vector = sealTestVector();
  const key = parseAgentCredentialKey(vector.recipientPrivateKey);
  const aad = agentCredentialAad(vector.sessionId, vector.requestId);

  it('opens the protocol test vector', () => {
    expect(openAgentCredential(key, vector.sealed, aad)).toEqual(JSON.parse(vector.plaintext));
  });

  it('refuses another key, another request and a changed byte', () => {
    const other = parseAgentCredentialKey(testSandboxKey().privateKey);
    expect(() => openAgentCredential(other, vector.sealed, aad)).toThrow();
    expect(() =>
      openAgentCredential(key, vector.sealed, agentCredentialAad(vector.sessionId, randomUUID())),
    ).toThrow();
    const tag = Buffer.from(vector.sealed.tag, 'base64');
    tag[0] = (tag[0] ?? 0) ^ 1;
    expect(() =>
      openAgentCredential(key, { ...vector.sealed, tag: tag.toString('base64') }, aad),
    ).toThrow();
  });

  it('reads only an X25519 private key', () => {
    expect(() => parseAgentCredentialKey('bm90IGEga2V5')).toThrow();
    // A valid Ed25519 key (test key, not a secret): the wrong curve.
    expect(() =>
      parseAgentCredentialKey('MC4CAQAwBQYDK2VwBCIEIA8mnSPfhokR6Sm5WYiH0YarXfUlvmXi+1fwsHXMhK7c'),
    ).toThrow(/X25519/);
  });
});
