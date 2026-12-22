// S8 (F10): runner tokens carry scopes and are bound to their sandbox's
// generation. A token of an earlier generation is refused on every runner
// route and on the WebSocket, including on a connection opened before the
// sandbox moved on: its next event, acknowledgement or request is refused,
// nothing is written, and the connection is closed. A token without a scope
// is refused where that scope is needed.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  PROTOCOL_VERSION,
  RUNNER_TOKEN_SCOPES,
  RUNNER_WS_PATH,
  RunnerAuthErrorSchema,
  runnerAgentCredentialPath,
  runnerArtifactUploadPath,
  runnerAttachmentPath,
  runnerEnvironmentPath,
  runnerGitCredentialPath,
  type RunnerTokenScope,
  type ServerMessage,
  type SessionDetail,
  type SessionEvent,
} from '@app/protocol';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { DATABASE, type Db } from '../src/db/database.js';
import { EventLogService } from '../src/events/event-log.service.js';
import { SandboxesService } from '../src/sandboxes/sandboxes.service.js';
import type { RunningServer } from '../src/server.js';
import { CommandsService } from '../src/sessions/commands.service.js';
import {
  RUNNER_EPOCH_HEADERS,
  ApiClient,
  createTestDatabase,
  FakeRunner,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
  waitForSandboxStart,
} from './harness.js';

let database: Awaited<ReturnType<typeof createTestDatabase>>;
let config: ReturnType<typeof testConfig>;
let server: RunningServer;
let api: ApiClient;
let db: Db;
let sandboxes: SandboxesService;
const provider = new StubSandboxProvider();
const cleanups: (() => Promise<void>)[] = [];

beforeAll(async () => {
  database = await createTestDatabase();
  config = testConfig(database.url);
  server = await startTestServer(config, provider);
  api = new ApiClient(server.url);
  await api.login();
  db = server.app.get<Db>(DATABASE);
  sandboxes = server.app.get(SandboxesService);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

afterAll(async () => {
  await server.close();
  await database.drop();
  await rm(config.blob.dir, { recursive: true, force: true });
});

/** A started session and its sandbox's token, without a runner connected. */
async function started(name: string) {
  const session = await api.json<SessionDetail>('POST', '/api/sessions', { name });
  const sandboxId = session.sandboxId ?? '';
  await waitForSandboxStart(api, session.id);
  return { sessionId: session.id, sandboxId, token: provider.tokenOf(sandboxId) };
}

/** A started session whose runner is connected and has received (not acked) the attach. */
async function connected(name: string) {
  const sandbox = await started(name);
  const runner = new FakeRunner(server.url, sandbox.sandboxId, sandbox.token);
  cleanups.push(() => runner.close());
  await runner.connect();
  const attach = await waitFor(() => {
    const message = runner.received.find(
      (m) => m.type === 'command' && m.command.kind === 'session.attach',
    );
    return message?.type === 'command' ? message.command : undefined;
  }, 'the attach command');
  return { ...sandbox, runner, attachId: attach.commandId };
}

/**
 * Moves a sandbox to its next generation behind this server instance's
 * back, as another instance stopping it or provisioning it again would:
 * no bus signal reaches this instance's gateway.
 */
async function supersede(sandboxId: string, how: 'stopped' | 'replaced'): Promise<void> {
  await db
    .updateTable('sandboxes')
    .set({
      generation: sql<number>`generation + 1`,
      ...(how === 'stopped' ? { status: 'stopped', ended_at: sql<Date>`now()` } : {}),
    })
    .where('id', '=', sandboxId)
    .execute();
}

async function closedWith(runner: FakeRunner, code: string): Promise<void> {
  await waitFor(
    () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
    'the server closes the runner connection',
  );
  expect(runner.received).toContainEqual(expect.objectContaining({ type: 'error', code }));
}

/** Opens the runner WebSocket and returns how the upgrade was refused. */
function upgradeRefusal(token: string): Promise<{ status: number; code: unknown }> {
  const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
    headers: { ...RUNNER_EPOCH_HEADERS, authorization: `Bearer ${token}` },
  });
  return new Promise((resolve, reject) => {
    socket.once('open', () => {
      socket.terminate();
      reject(new Error('The upgrade was accepted'));
    });
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => (text += chunk));
      response.on('end', () => {
        resolve({
          status: response.statusCode ?? 0,
          code: RunnerAuthErrorSchema.parse(JSON.parse(text)).code,
        });
      });
    });
  });
}

/** Status and error code of each runner HTTP route, called with `token`. */
async function routes(sessionId: string, token: string) {
  const authorization = `Bearer ${token}`;
  const answer = async (response: Response) => {
    const text = await response.text();
    const body = (text === '' ? {} : JSON.parse(text)) as { code?: unknown };
    return { status: response.status, code: body.code ?? null };
  };
  const json = { authorization, 'content-type': 'application/json' };
  const bytes = Buffer.from('report');
  return {
    git: await answer(
      await fetch(`${server.url}${runnerGitCredentialPath(sessionId)}`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({
          requestId: randomUUID(),
          operation: 'fetch',
          repoUrl: 'https://github.com/acme/app.git',
          fresh: false,
        }),
      }),
    ),
    environment: await answer(
      await fetch(`${server.url}${runnerEnvironmentPath(sessionId)}`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ requestId: randomUUID() }),
      }),
    ),
    agentCredential: await answer(
      await fetch(`${server.url}${runnerAgentCredentialPath(sessionId)}`, {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ requestId: randomUUID() }),
      }),
    ),
    attachment: await answer(
      await fetch(`${server.url}${runnerAttachmentPath(sessionId, randomUUID())}`, {
        headers: { authorization },
      }),
    ),
    artifact: await answer(
      await fetch(
        `${server.url}${runnerArtifactUploadPath(sessionId, {
          requestId: randomUUID(),
          name: 'report.txt',
          mediaType: 'text/plain',
          sha256: 'a'.repeat(64),
        })}`,
        {
          method: 'POST',
          headers: { authorization, 'content-type': 'application/octet-stream' },
          body: new Uint8Array(bytes),
        },
      ),
    ),
  };
}

/** Every runner route answers 401 with `code`. */
async function everyRouteRefuses(sessionId: string, token: string, code: string): Promise<void> {
  const answers = await routes(sessionId, token);
  for (const answer of Object.values(answers)) expect(answer).toEqual({ status: 401, code });
  expect(await upgradeRefusal(token)).toEqual({ status: 401, code });
}

async function grantOf(sandboxId: string) {
  return db
    .selectFrom('runner_tokens')
    .select(['generation', 'scopes'])
    .where('sandbox_id', '=', sandboxId)
    .orderBy('generation')
    .execute();
}

async function setScopes(sandboxId: string, scopes: RunnerTokenScope[]): Promise<void> {
  await db
    .updateTable('runner_tokens')
    .set({ scopes })
    .where('sandbox_id', '=', sandboxId)
    .execute();
}

function authorize(token: string, scope: RunnerTokenScope) {
  return sandboxes.authorizeRunner(
    {
      headers: { authorization: `Bearer ${token}` },
      socket: { remoteAddress: provider.runnerAddress } as Socket,
    },
    scope,
  );
}

function turnStarted(seq: number): SessionEvent {
  return { seq, ts: new Date().toISOString(), type: 'turn.started', payload: { turnId: 't' } };
}

async function lastSeq(sessionId: string): Promise<number> {
  const row = await db
    .selectFrom('sessions')
    .select('last_seq')
    .where('id', '=', sessionId)
    .executeTakeFirstOrThrow();
  return row.last_seq;
}

async function commandStatus(commandId: string): Promise<string> {
  const row = await db
    .selectFrom('runner_commands')
    .select('status')
    .where('id', '=', commandId)
    .executeTakeFirstOrThrow();
  return row.status;
}

describe('runner token scopes', () => {
  it('issues an in-sandbox runner only its own scopes, for its first generation', async () => {
    const { sandboxId, token } = await started('issued');
    const scopes = [...RUNNER_TOKEN_SCOPES];
    expect(await grantOf(sandboxId)).toEqual([{ generation: 1, scopes }]);
    expect((await sandboxes.find(sandboxId))?.generation).toBe(1);
    // The helper every runner route calls, `agent_credential` included.
    for (const scope of scopes) {
      const auth = await authorize(token, scope);
      expect(auth.ok && auth.grant).toEqual({
        sandboxId,
        generation: 1,
        scopes,
      });
    }
    // A grant stored before the agent host mode was removed keeps its other scopes.
    await db
      .updateTable('runner_tokens')
      .set({ scopes: ['events', 'agent_host'] })
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const legacy = await authorize(token, 'events');
    expect(legacy.ok && legacy.grant.scopes).toEqual(['events']);
  });

  it('refuses a token without the scope each route and the WebSocket need', async () => {
    const { sessionId, sandboxId, token } = await started('scopes');
    const original = new FakeRunner(server.url, sandboxId, token);
    cleanups.push(() => original.close());
    await original.connect();
    await original.close();
    await setScopes(sandboxId, ['git', 'agent_credential']);
    const withoutEvents = await routes(sessionId, token);
    const missing = { status: 403, code: 'insufficient_scope' };
    expect(withoutEvents.environment).toEqual(missing);
    expect(withoutEvents.attachment).toEqual(missing);
    expect(withoutEvents.artifact).toEqual(missing);
    // The git scope is accepted, but this session has no project for managed credentials.
    expect(withoutEvents.git).toEqual({ status: 501, code: 'not_configured' });
    expect(await upgradeRefusal(token)).toEqual(missing);
    expect(await authorize(token, 'events')).toEqual({ ok: false, code: 'insufficient_scope' });

    // Past the token, the agent credential route answers no credential (a fake session).
    expect(withoutEvents.agentCredential).toEqual({ status: 200, code: null });

    await setScopes(sandboxId, ['events']);
    const eventsOnly = await routes(sessionId, token);
    expect(eventsOnly.git).toEqual(missing);
    expect(eventsOnly.agentCredential).toEqual(missing);
    expect(eventsOnly.environment.status).toBe(200);
    expect(eventsOnly.attachment.code).toBe('not_found');
    expect(await authorize(token, 'agent_credential')).toEqual({
      ok: false,
      code: 'insufficient_scope',
    });
    // The WebSocket needs nothing else.
    const runner = new FakeRunner(server.url, sandboxId, token);
    cleanups.push(() => runner.close());
    await runner.connect();
  });

  it('ignores a scope name this server does not know', async () => {
    const { sandboxId, token } = await started('unknown scope');
    await db
      .updateTable('runner_tokens')
      .set({ scopes: ['admin', 'git'] })
      .where('sandbox_id', '=', sandboxId)
      .execute();
    const auth = await authorize(token, 'git');
    expect(auth.ok && auth.grant.scopes).toEqual(['git']);
  });
});

describe('a token of an earlier sandbox generation', () => {
  it.each(['stopped', 'replaced'] as const)(
    'refuses the next event of a connection opened before its sandbox was %s, and closes it',
    async (how) => {
      const { sessionId, sandboxId, token, runner } = await connected(`event ${how}`);
      const before = await lastSeq(sessionId);
      await supersede(sandboxId, how);
      runner.send({ type: 'events', sessionId, events: [turnStarted(before + 1)] });
      await closedWith(runner, 'token_superseded');
      expect(await lastSeq(sessionId)).toBe(before);
      await everyRouteRefuses(sessionId, token, 'token_superseded');
    },
  );

  it.each(['stopped', 'replaced'] as const)(
    'refuses the next acknowledgement of a connection opened before its sandbox was %s',
    async (how) => {
      const { sandboxId, runner, attachId } = await connected(`ack ${how}`);
      await supersede(sandboxId, how);
      runner.send({ type: 'command.ack', commandId: attachId });
      await closedWith(runner, 'token_superseded');
      expect(await commandStatus(attachId)).toBe('pending');
    },
  );

  it('refuses the git request of a runner whose connection is still open', async () => {
    const { sessionId, sandboxId, token, runner } = await connected('git open');
    await supersede(sandboxId, 'replaced');
    expect((await routes(sessionId, token)).git).toEqual({
      status: 401,
      code: 'token_superseded',
    });
    // Its next frame, whatever it is, closes the connection.
    runner.send({ type: 'command.receipts', commandIds: [randomUUID()] });
    await closedWith(runner, 'token_superseded');
  });

  it('handles no frame of any kind once the sandbox moved on', async () => {
    const { sessionId, sandboxId, runner } = await connected('any frame');
    const request = { op: 'list_workers', includeArchived: false } as const;
    // Answered while the token holds (a worker may not use the tools).
    expect((await runner.orchestrate(sessionId, request)).status).toBe('error');
    await supersede(sandboxId, 'replaced');
    runner.send({ type: 'orchestrator.request', requestId: randomUUID(), sessionId, request });
    await closedWith(runner, 'token_superseded');
    expect(runner.received.some((m) => m.type === 'orchestrator.response')).toBe(false);
  });

  it('refuses the hello of a connection upgraded before the sandbox moved on', async () => {
    const { sandboxId, token } = await started('hello');
    const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}${RUNNER_WS_PATH}`, {
      headers: { ...RUNNER_EPOCH_HEADERS, authorization: `Bearer ${token}` },
    });
    cleanups.push(async () => {
      socket.terminate();
      await Promise.resolve();
    });
    const received: ServerMessage[] = [];
    socket.on('message', (data: Buffer) => {
      received.push(JSON.parse(data.toString('utf8')) as ServerMessage);
    });
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    await supersede(sandboxId, 'replaced');
    socket.send(
      JSON.stringify({
        type: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        sandboxId,
        runnerVersion: 'test',
        sessions: [],
      }),
    );
    await waitFor(
      () => (socket.readyState === WebSocket.CLOSED ? true : undefined),
      'the server closes the connection',
    );
    expect(received).toEqual([
      expect.objectContaining({ type: 'error', code: 'token_superseded' }),
    ]);
    expect((await sandboxes.find(sandboxId))?.runner_connected).toBe(false);
  });

  it('closes a silent connection without waiting for its next frame', async () => {
    const { sandboxId, runner } = await connected('silent');
    await supersede(sandboxId, 'replaced');
    // No frame and no signal: the outbox poll (2 s) or the liveness pass
    // (15 s) reads the generation.
    await waitFor(
      () => (runner.socket?.readyState === WebSocket.CLOSED ? true : undefined),
      'the liveness pass closes the connection',
      25_000,
    );
    expect(runner.received).toContainEqual(
      expect.objectContaining({ type: 'error', code: 'token_superseded' }),
    );
  });
});

describe('the sandbox lifecycle starts a new generation', () => {
  it('when the session stops: the open connection is closed and the token refused everywhere', async () => {
    const { sessionId, sandboxId, token, runner, attachId } = await connected('stop');
    runner.send({ type: 'command.ack', commandId: attachId });
    await api.json('POST', `/api/sessions/${sessionId}/stop`);
    await runner.nextCommand('session.detach');
    await runner.emit(sessionId, (await lastSeq(sessionId)) + 1, [
      { type: 'session.detached', payload: { reason: 'stop_requested' } },
    ]);
    await waitFor(
      async () => ((await sandboxes.find(sandboxId))?.status === 'stopped' ? true : undefined),
      'stopped',
    );
    expect((await sandboxes.find(sandboxId))?.generation).toBe(2);
    await closedWith(runner, 'token_superseded');
    await everyRouteRefuses(sessionId, token, 'token_superseded');

    // Deleting the session deletes the sandbox and its tokens: unknown from then on.
    await api.json('DELETE', `/api/sessions/${sessionId}`, undefined, [200, 204]);
    expect(await grantOf(sandboxId)).toEqual([]);
    await everyRouteRefuses(sessionId, token, 'unauthorized');
  });

  it('when the sandbox crashes', async () => {
    const { sessionId, sandboxId, token, runner } = await connected('crash');
    provider.states.set(sandboxId, {
      status: 'exited',
      exitCode: 1,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    await waitFor(
      async () => ((await sandboxes.find(sandboxId))?.status === 'crashed' ? true : undefined),
      'crashed',
    );
    expect((await sandboxes.find(sandboxId))?.generation).toBe(2);
    await closedWith(runner, 'token_superseded');
    expect((await routes(sessionId, token)).git).toEqual({
      status: 401,
      code: 'token_superseded',
    });
  });

  it('when the sandbox fails', async () => {
    const { sessionId, sandboxId, token } = await started('fail');
    expect(await sandboxes.fail(sandboxId, 'provision_failed', 'test failure')).toBe(true);
    expect((await sandboxes.find(sandboxId))?.generation).toBe(2);
    expect((await routes(sessionId, token)).environment).toEqual({
      status: 401,
      code: 'token_superseded',
    });
  });
});

describe('writes and sends check the generation under the token lock', () => {
  /**
   * Ends a sandbox in a transaction left open, locking as lifecycle code
   * does: the sandbox row, then its runner tokens.
   */
  async function pendingBump(sandboxId: string) {
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    await client.query('begin');
    await client.query('select id from sandboxes where id = $1 for no key update', [sandboxId]);
    await client.query('select token_hash from runner_tokens where sandbox_id = $1 for update', [
      sandboxId,
    ]);
    await client.query(
      "update sandboxes set generation = generation + 1, status = 'stopped' where id = $1",
      [sandboxId],
    );
    cleanups.push(async () => {
      await client.end().catch(() => undefined);
    });
    return async () => {
      await client.query('commit');
    };
  }

  it('an ingest that waited for a new generation to commit writes nothing', async () => {
    const { sessionId, sandboxId } = await started('ingest lock');
    const before = await lastSeq(sessionId);
    const commit = await pendingBump(sandboxId);
    let done = false;
    const ingest = server.app
      .get(EventLogService)
      .ingestRunnerEvents(sandboxId, sessionId, [turnStarted(before + 1)], () => true, {
        sandboxId,
        generation: 1,
      })
      .finally(() => {
        done = true;
      });
    await sleep(300);
    // It waits for the sandbox row, held by the change of generation.
    expect(done).toBe(false);
    await commit();
    expect(await ingest).toMatchObject({ refused: 'token_superseded', upToSeq: 0 });
    expect(await lastSeq(sessionId)).toBe(before);
  });

  it('an acknowledgement that waited for a new generation to commit records nothing', async () => {
    const { sandboxId } = await started('ack lock');
    const attach = await db
      .selectFrom('runner_commands')
      .select('id')
      .where('sandbox_id', '=', sandboxId)
      .where('kind', '=', 'session.attach')
      .executeTakeFirstOrThrow();
    const commit = await pendingBump(sandboxId);
    const settle = server.app
      .get(CommandsService)
      .settleFromRunner({ sandboxId, generation: 1 }, attach.id, null);
    await sleep(300);
    await commit();
    expect(await settle).toBe('token_superseded');
    expect(await commandStatus(attach.id)).toBe('pending');
  });

  it('a liveness update does not wait for a write in progress', async () => {
    const { sessionId, sandboxId } = await started('liveness');
    // An ingest holding its token lock, stalled on its session row.
    const blocker = new pg.Client({ connectionString: database.url });
    await blocker.connect();
    await blocker.query('begin');
    await blocker.query('select id from sessions where id = $1 for update', [sessionId]);
    cleanups.push(async () => {
      await blocker.end().catch(() => undefined);
    });
    const grant = { sandboxId, generation: 1 };
    const ingest = server.app
      .get(EventLogService)
      .ingestRunnerEvents(
        sandboxId,
        sessionId,
        [turnStarted((await lastSeq(sessionId)) + 1)],
        () => true,
        grant,
      );
    await sleep(200);
    await sandboxes.runnerSeen(grant);
    await sandboxes.runnerDisconnected(grant);
    await blocker.query('rollback');
    expect(await ingest).toMatchObject({ refused: null });
  });

  it('a command stored after its session was locked does not wait for a crash being recorded', async () => {
    const { sessionId, sandboxId } = await started('cue crash');
    // As a command cue does: the session first, then the command, whose
    // foreign key reads the sandbox row (FOR KEY SHARE).
    const cue = new pg.Client({ connectionString: database.url });
    await cue.connect();
    cleanups.push(async () => {
      await cue.end().catch(() => undefined);
    });
    // Waiting for a lock at all fails the insert, instead of a deadlock later.
    await cue.query("set lock_timeout = '300ms'");
    await cue.query('begin');
    await cue.query('select id from sessions where id = $1 for update', [sessionId]);
    provider.states.set(sandboxId, {
      status: 'exited',
      exitCode: 1,
      oomKilled: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    });
    // The monitor records the crash and waits for that session.
    await waitFor(async () => {
      const { rows } = await cue.query<{ waiting: number }>(
        `select count(*)::int as waiting from pg_stat_activity
         where wait_event_type = 'Lock' and datname = current_database()`,
      );
      return (rows[0]?.waiting ?? 0) > 0 ? true : undefined;
    }, 'the crash to wait for the session');
    const commandId = randomUUID();
    await cue.query(
      `insert into runner_commands (id, sandbox_id, session_id, kind, command)
       values ($1, $2, $3, 'session.cancel_prompt', $4)`,
      [
        commandId,
        sandboxId,
        sessionId,
        JSON.stringify({ kind: 'session.cancel_prompt', sessionId, commandId }),
      ],
    );
    await cue.query('commit');
    await waitFor(
      async () => ((await sandboxes.find(sandboxId))?.status === 'crashed' ? true : undefined),
      'crashed',
    );
    expect((await sandboxes.find(sandboxId))?.generation).toBe(2);
  });

  it('sends no command once another instance moved the generation during delivery', async () => {
    const { sandboxId, token } = await started('delivery race');
    const commands = server.app.get(CommandsService);
    const pending = commands.pending.bind(commands);
    let moved = false;
    // The outbox is read, then another server instance ends the sandbox
    // before this one sends what it read.
    const spy = vi.spyOn(commands, 'pending').mockImplementation(async (id) => {
      const read = await pending(id);
      if (id === sandboxId && !moved) {
        moved = true;
        await supersede(sandboxId, 'replaced');
      }
      return read;
    });
    cleanups.push(() => {
      spy.mockRestore();
      return Promise.resolve();
    });
    const runner = new FakeRunner(server.url, sandboxId, token);
    cleanups.push(() => runner.close());
    await runner.connect();
    await closedWith(runner, 'token_superseded');
    expect(moved).toBe(true);
    expect(runner.received.some((message) => message.type === 'command')).toBe(false);
  });

  it("a reviewer's submission waiting for its worker does not hold up the reviewer's end", async () => {
    const worker = await started('review worker');
    const reviewer = await started('reviewer');
    const reviewId = randomUUID();
    await db
      .insertInto('review_runs')
      .values({
        id: reviewId,
        session_id: worker.sessionId,
        reviewer_session_id: reviewer.sessionId,
        pull_request_number: 1,
        pull_request_title: 'Change',
        head_commit: 'a'.repeat(40),
        agent: JSON.stringify({ driver: 'fake' }),
        trigger: 'manual',
        status: 'running',
      })
      .execute();
    // A slow batch of the worker holds the worker's session row.
    const blocker = new pg.Client({ connectionString: database.url });
    await blocker.connect();
    cleanups.push(async () => {
      await blocker.end().catch(() => undefined);
    });
    await blocker.query('begin');
    await blocker.query('select id from sessions where id = $1 for update', [worker.sessionId]);
    const before = await lastSeq(reviewer.sessionId);
    const submission = server.app.get(EventLogService).ingestRunnerEvents(
      reviewer.sandboxId,
      reviewer.sessionId,
      [
        {
          seq: before + 1,
          ts: new Date().toISOString(),
          type: 'review.submitted',
          payload: {
            reviewId,
            turnId: 'review',
            verdict: 'approved',
            summary: 'Fine.',
            comments: [],
          },
        },
      ],
      () => true,
      { sandboxId: reviewer.sandboxId, generation: 1 },
    );
    // The submission waits for the worker.
    await waitFor(async () => {
      const { rows } = await blocker.query<{ waiting: number }>(
        `select count(*)::int as waiting from pg_stat_activity
         where wait_event_type = 'Lock' and datname = current_database()`,
      );
      return (rows[0]?.waiting ?? 0) > 0 ? true : undefined;
    }, 'the submission to wait for the worker');
    // The reviewer's sandbox ends meanwhile (a forced stop, a failure).
    const ending = sandboxes.fail(
      reviewer.sandboxId,
      'provision_failed',
      'Ended during a submission',
    );
    const first = await Promise.race([
      ending.then(() => 'ended' as const),
      sleep(3_000).then(() => 'still waiting' as const),
    ]);
    await blocker.query('rollback');
    await ending;
    expect(first).toBe('ended');
    expect(await submission).toMatchObject({ refused: 'token_superseded' });
    // The end wrote its own `session.failed`; the submission stored nothing.
    const types = await db
      .selectFrom('session_events')
      .select('type')
      .where('session_id', '=', reviewer.sessionId)
      .where('seq', '>', before)
      .execute();
    expect(types.map(({ type }) => type)).toEqual(['session.failed']);
  });

  it("a batch naming another sandbox's session neither waits for it nor holds up its own sandbox's end", async () => {
    const sender = await started('sender');
    const other = await started('other sandbox');
    // A long transaction (a slow batch) holds the other sandbox's session.
    const blocker = new pg.Client({ connectionString: database.url });
    await blocker.connect();
    cleanups.push(async () => {
      await blocker.end().catch(() => undefined);
    });
    await blocker.query('begin');
    await blocker.query('select id from sessions where id = $1 for update', [other.sessionId]);
    const before = await lastSeq(other.sessionId);
    const batch = server.app
      .get(EventLogService)
      .ingestRunnerEvents(
        sender.sandboxId,
        other.sessionId,
        [turnStarted(before + 1)],
        () => true,
        { sandboxId: sender.sandboxId, generation: 1 },
      );
    const answered = await Promise.race([
      batch.then((result) => result.closedReason),
      sleep(3_000).then(() => 'still waiting'),
    ]);
    // The sender's session is stopped meanwhile. No runner is connected to
    // detach it, so the stop job forces it at once, as after the detach
    // deadline: it ends the sandbox (`stopForSession`, `lockForEnd`).
    await api.json('POST', `/api/sessions/${sender.sessionId}/stop`);
    const first = await waitFor(
      async () =>
        (await sandboxes.find(sender.sandboxId))?.status === 'stopped' ? true : undefined,
      'the forced stop',
      5_000,
    ).then(
      () => 'stopped',
      () => 'still waiting',
    );
    await blocker.query('rollback');
    await batch;
    expect(answered).toBe('unknown session');
    expect(first).toBe('stopped');
    expect((await sandboxes.find(sender.sandboxId))?.generation).toBe(2);
    expect(await lastSeq(other.sessionId)).toBe(before);
  });

  it('a current grant writes as before', async () => {
    const { sessionId, sandboxId } = await started('current');
    const before = await lastSeq(sessionId);
    const result = await server.app
      .get(EventLogService)
      .ingestRunnerEvents(sandboxId, sessionId, [turnStarted(before + 1)], () => true, {
        sandboxId,
        generation: 1,
      });
    expect(result).toMatchObject({ refused: null, upToSeq: before + 1 });
  });
});
