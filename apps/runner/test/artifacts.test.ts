import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { symlink, truncate, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  ARTIFACT_UPLOAD_HTTP_STATUS,
  ARTIFACT_UPLOAD_TIMEOUT_MS,
  ArtifactUploadQuerySchema,
  MAX_ARTIFACT_BYTES,
  type Artifact,
  type ArtifactUploadErrorCode,
  type PromptSource,
} from '@app/protocol';
import { afterEach, beforeEach, expect, inject, it, vi } from 'vitest';
import { agentToolEnvironment, toolPaths } from '../src/tools/install.js';
import { ARTIFACT_TOOL_NAME } from '../src/tools/tool-protocol.js';
import { Harness, permissionCommand, promptCommand, TOKEN, waitFor } from './helpers.js';

const exec = promisify(execFile);
let harness: Harness;
let sessionId: string;
let workdir: string;

beforeEach(async () => {
  harness = await Harness.create();
  sessionId = randomUUID();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await harness.cleanup();
});

async function attach() {
  const runner = await harness.startRunner();
  await harness.attach(sessionId);
  workdir = (await harness.nth(sessionId, 'session.ready')).payload.workdir;
  return runner;
}

async function commandFor(id: string, args: string[]) {
  const paths = toolPaths(harness.dataDir, { toolsPath: inject('toolsPath') });
  const env = { ...process.env, ...agentToolEnvironment(paths, id) };
  try {
    const result = await exec(ARTIFACT_TOOL_NAME, args, { cwd: workdir, env, timeout: 8_000 });
    return { exitCode: 0, ...result };
  } catch (error) {
    const result = error as { code: unknown; stdout: string; stderr: string };
    if (typeof result.code !== 'number') throw error;
    return { exitCode: result.code, stdout: result.stdout, stderr: result.stderr };
  }
}

function command(...args: string[]) {
  return commandFor(sessionId, args);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function receive(req: IncomingMessage) {
  const url = new URL(req.url ?? '', 'http://fake');
  const query = ArtifactUploadQuerySchema.parse(Object.fromEntries(url.searchParams));
  const bytes: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) bytes.push(chunk);
  return {
    query,
    keys: [...url.searchParams.keys()],
    path: url.pathname,
    authorized: req.headers.authorization === `Bearer ${TOKEN}`,
    size: req.headers['content-length'],
    type: req.headers['content-type'],
    bytes: Buffer.concat(bytes),
  };
}

function artifactFor(upload: Awaited<ReturnType<typeof receive>>): Artifact {
  const { query } = upload;
  return {
    id: randomUUID(),
    sessionId,
    projectId: null,
    createdAt: new Date().toISOString(),
    name: query.name,
    mediaType: query.mediaType,
    sha256: query.sha256,
    size: upload.bytes.length,
  };
}

function respond(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function refuse(res: ServerResponse, code: ArtifactUploadErrorCode) {
  const status = ARTIFACT_UPLOAD_HTTP_STATUS[code];
  respond(res, status, { statusCode: status, code, error: 'Test failure', message: 'Refused' });
}

it('explains usage and uploads exact bytes before recording the server reference', async () => {
  await attach();
  expect(harness.storage.hellos[0]?.capabilities).toContain('artifacts');
  const help = await command('--help');
  expect(help).toMatchObject({ exitCode: 0, stderr: '' });
  expect(help.stdout).toContain('Usage: orch-artifact [--] <path>');
  expect((await command()).exitCode).toBe(2);
  expect((await command('--unknown')).exitCode).toBe(2);
  const file = '-daily report & résumé.MD';
  const bytes = Buffer.alloc(140_000, Buffer.from([0, 0x80, 0xff, 13, 10]));
  await writeFile(join(workdir, file), bytes);
  const received = deferred<Awaited<ReturnType<typeof receive>>>();
  const release = deferred<undefined>();
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    received.resolve(upload);
    await release.promise;
    respond(res, 201, { ...artifactFor(upload), name: 'Server redacted name.md' });
  };
  const pending = command('--', file);
  try {
    expect(await received.promise).toMatchObject({
      path: `/api/runner/sessions/${sessionId}/artifacts`,
      keys: ['requestId', 'name', 'mediaType', 'sha256'],
      authorized: true,
      size: String(bytes.length),
      type: 'application/octet-stream',
      bytes,
      query: {
        name: file,
        mediaType: 'text/markdown',
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    });
    expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(0);
  } finally {
    release.resolve(undefined);
  }
  const result = await pending;
  const { payload } = await harness.nth(sessionId, 'artifact.created');
  expect(result).toEqual({ exitCode: 0, stdout: `${payload.artifact.id}\n`, stderr: '' });
  expect(payload).toEqual({
    artifact: {
      id: payload.artifact.id,
      name: 'Server redacted name.md',
      mediaType: 'text/markdown',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
    },
    toolCallId: null,
    turnId: null,
  });
});

it('uploads under the configured server URL path prefix', async () => {
  const pathPrefix = '/proxy/runner';
  await harness.cleanup();
  harness = await Harness.create({ pathPrefix });
  await attach();
  await writeFile(join(workdir, 'report.txt'), 'report');
  const received = deferred<Awaited<ReturnType<typeof receive>>>();
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    received.resolve(upload);
    respond(res, 201, artifactFor(upload));
  };

  const result = await command('report.txt');
  expect(result).toMatchObject({ exitCode: 0, stderr: '' });
  expect(await received.promise).toMatchObject({
    path: `${pathPrefix}/api/runner/sessions/${sessionId}/artifacts`,
    authorized: true,
  });
  const { payload } = await harness.nth(sessionId, 'artifact.created');
  expect(result.stdout.trim()).toBe(payload.artifact.id);
});

it('advertises artifacts only when its tool bundle is available', async () => {
  await harness.startRunner({
    git: { tools: { toolsPath: join(harness.dataDir, 'missing.mjs') } },
  });
  const capabilities = harness.storage.hellos[0]?.capabilities;
  expect(capabilities).toContain('automation.prompts');
  expect(capabilities).not.toContain('artifacts');
});

it('handles an empty file, an in-workspace symlink and the default media type', async () => {
  await attach();
  await writeFile(join(workdir, 'empty'), '');
  const path = join(workdir, 'empty.unknown');
  await symlink('empty', path);
  const received = deferred<Awaited<ReturnType<typeof receive>>>();
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    received.resolve(upload);
    respond(res, 201, artifactFor(upload));
  };
  expect(await command(path)).toMatchObject({ exitCode: 0 });
  expect(await received.promise).toMatchObject({
    query: { name: 'empty.unknown', mediaType: 'application/octet-stream' },
    size: '0',
    bytes: Buffer.alloc(0),
  });
});

it('refuses traversal, symlink escapes, missing paths, directories and oversized files locally', async () => {
  await attach();
  const outside = join(harness.dataDir, 'outside.txt');
  await writeFile(outside, 'outside');
  await symlink(outside, join(workdir, 'escape.txt'));
  await symlink(harness.dataDir, join(workdir, 'escape-dir'));
  const oversized = join(workdir, 'oversized.zip');
  await writeFile(oversized, '');
  await truncate(oversized, MAX_ARTIFACT_BYTES + 1);
  let requests = 0;
  harness.storage.artifactHandler = async (req, res) => {
    requests += 1;
    await receive(req);
    refuse(res, 'internal');
  };
  for (const [file, message] of [
    ['../outside.txt', /inside .*workspace/],
    ['escape.txt', /inside .*workspace/],
    ['escape-dir/outside.txt', /inside .*workspace/],
    ['missing.txt', /File not found/],
    ['.', /regular file/],
    [oversized, /exceeds 100 MiB/],
  ] as const) {
    const result = await command(file);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(message);
  }
  expect(requests).toBe(0);
  expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(0);
});

it('retries a lost reply with the same request ID and snapshot even if the source changed', async () => {
  await attach();
  const path = join(workdir, 'report.txt');
  await writeFile(path, 'original');
  const attempts: Awaited<ReturnType<typeof receive>>[] = [];
  let stored: Artifact | undefined;
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    attempts.push(upload);
    if (stored === undefined) {
      stored = artifactFor(upload);
      await writeFile(path, 'changed');
      req.socket.destroy();
      return;
    }
    respond(res, 200, stored);
  };
  expect(await command(path)).toMatchObject({ exitCode: 0 });
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(attempts[1]?.bytes.toString()).toBe('original');
  const created = await harness.nth(sessionId, 'artifact.created');
  expect(created.payload.artifact.id).toBe(stored?.id);
  expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(1);
});

it.each(['size_mismatch', 'digest_mismatch', 'internal'] as const)(
  'makes three attempts for %s and records no artifact on failure',
  async (code) => {
    await attach();
    await writeFile(join(workdir, 'report.txt'), 'report');
    const ids: string[] = [];
    harness.storage.artifactHandler = async (req, res) => {
      const { query } = await receive(req);
      ids.push(query.requestId);
      refuse(res, code);
    };
    const result = await command('report.txt');
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('after 3 attempts');
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(1);
    expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(0);
  },
);

it.each(['unauthorized', 'not_found', 'session_closed', 'too_large', 'limit_reached'] as const)(
  'does not retry %s',
  async (code) => {
    await attach();
    await writeFile(join(workdir, 'report.txt'), 'report');
    let attempts = 0;
    harness.storage.artifactHandler = async (req, res) => {
      await receive(req);
      attempts += 1;
      refuse(res, code);
    };
    expect(await command('report.txt')).toMatchObject({ exitCode: 1, stdout: '' });
    expect(attempts).toBe(1);
    expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(0);
  },
);

it('uses a fresh ten-minute timeout on each attempt and retries a timed-out reply', async () => {
  await attach();
  await writeFile(join(workdir, 'report.txt'), 'report');
  const deadlines: AbortController[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    if (ms !== ARTIFACT_UPLOAD_TIMEOUT_MS) return timeout(ms);
    const controller = new AbortController();
    deadlines.push(controller);
    return controller.signal;
  });
  let attempts = 0;
  // Keep the fake endpoint's first response open until its deadline fires.
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    attempts += 1;
    if (attempts === 1) deadlines[0]?.abort();
    else respond(res, 201, artifactFor(upload));
  };
  expect(await command('report.txt')).toMatchObject({ exitCode: 0 });
  expect(deadlines).toHaveLength(2);
  expect(attempts).toBe(2);
  await harness.nth(sessionId, 'artifact.created');
});

it('enforces the runner-wide two-upload limit and reopens a slot after each upload', async () => {
  await attach();
  const otherSession = randomUUID();
  await harness.attach(otherSession);
  await writeFile(join(workdir, 'report.txt'), 'report');
  let attempts = 0;
  const release = deferred<undefined>();
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    attempts += 1;
    await release.promise;
    respond(res, 201, { ...artifactFor(upload), sessionId: upload.path.split('/')[4] });
  };
  const first = command('report.txt');
  const second = commandFor(otherSession, ['report.txt']);
  try {
    await waitFor(() => attempts === 2, 'two uploads');
    const busy = await command('report.txt');
    expect(busy.exitCode).toBe(1);
    expect(busy.stderr).toContain('already running');
    expect(attempts).toBe(2);
  } finally {
    release.resolve(undefined);
  }
  expect(await Promise.all([first, second])).toEqual([
    expect.objectContaining({ exitCode: 0 }),
    expect.objectContaining({ exitCode: 0 }),
  ]);
  expect(await command('report.txt')).toMatchObject({ exitCode: 0 });
  expect(attempts).toBe(3);
});

it('rejects invalid receipts and redirects, and keeps prompts working with an older server', async () => {
  await attach();
  await writeFile(join(workdir, 'report.txt'), 'report');
  const unsupported = await command('report.txt');
  expect(unsupported.exitCode).toBe(1);
  expect(unsupported.stderr).toContain('does not offer artifact uploads');
  let requests = 0;
  harness.storage.artifactHandler = async (req, res) => {
    const upload = await receive(req);
    requests += 1;
    if (requests === 1) {
      res.writeHead(307, { Location: req.url }).end();
    } else {
      respond(res, 201, { ...artifactFor(upload), sha256: '0'.repeat(64) });
    }
  };
  const redirect = await command('report.txt');
  expect(redirect.exitCode).toBe(1);
  expect(redirect.stderr).toContain('HTTP 307');
  const invalid = await command('report.txt');
  expect(invalid.exitCode).toBe(1);
  expect(invalid.stderr).toContain('invalid artifact metadata');
  expect(requests).toBe(2);
  expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(0);
  const prompt = promptCommand(sessionId);
  harness.server.sendCommand(prompt);
  expect((await harness.nth(sessionId, 'user.message')).payload).not.toHaveProperty('source');
  await harness.nth(sessionId, 'turn.started');
});

it('stops an in-flight command on runner restart and sends only persisted artifact events', async () => {
  const runner = await attach();
  await writeFile(join(workdir, 'report.txt'), 'report');
  const stored: Artifact[] = [];
  const release = deferred<undefined>();
  harness.storage.artifactHandler = async (req, res) => {
    const artifact = artifactFor(await receive(req));
    stored.push(artifact);
    if (stored.length === 2) await release.promise;
    respond(res, 201, artifact);
  };
  harness.server.commitEvents = false;
  expect(await command('report.txt')).toMatchObject({ exitCode: 0 });
  const interrupted = command('report.txt');
  try {
    await waitFor(() => stored.length === 2, 'second upload stored');
    await harness.stopRunner(runner);
    const result = await interrupted;
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toMatch(/Check .*Artifacts before trying again/);
    harness.server.commitEvents = true;
    await harness.startRunner();
    const event = await harness.nth(sessionId, 'artifact.created');
    expect(event.payload.artifact.id).toBe(stored[0]?.id);
    expect(await command('report.txt')).toMatchObject({ exitCode: 0 });
    const next = await harness.nth(sessionId, 'artifact.created', 2);
    expect(next.payload.artifact.id).toBe(stored[2]?.id);
    expect(harness.storage.ofType(sessionId, 'artifact.created')).toHaveLength(2);
  } finally {
    release.resolve(undefined);
  }
});

it('announces automation prompt support and runs and attributes the scheduled turn', async () => {
  await attach();
  expect(harness.storage.hellos[0]?.capabilities).toContain('automation.prompts');
  const source: PromptSource = {
    kind: 'automation',
    automationId: randomUUID(),
    runId: randomUUID(),
    name: 'Daily report',
  };
  const prompt = { ...promptCommand(sessionId), source };
  harness.server.sendCommand(prompt);
  expect((await harness.nth(sessionId, 'user.message')).payload).toMatchObject({
    commandId: prompt.commandId,
    source,
    text: prompt.text,
  });
  const { payload } = await harness.nth(sessionId, 'turn.started');
  expect(payload.commandId).toBe(prompt.commandId);
  const permission = await harness.nth(sessionId, 'permission.requested');
  await writeFile(join(workdir, 'report.txt'), 'report');
  harness.storage.artifactHandler = async (req, res) => {
    respond(res, 201, artifactFor(await receive(req)));
  };
  expect(await command('report.txt')).toMatchObject({ exitCode: 0 });
  expect((await harness.nth(sessionId, 'artifact.created')).payload.turnId).toBe(payload.turnId);
  harness.server.sendCommand(permissionCommand(sessionId, permission.payload.requestId, 'allow'));
  expect((await harness.nth(sessionId, 'turn.completed')).payload).toMatchObject({
    turnId: payload.turnId,
    stopReason: 'end_turn',
  });
});
