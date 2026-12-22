import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const { E2E_BASE_URL: base, E2E_PROJECT: project, E2E_COMPOSE_FILE: composeFile } = process.env;
// The env file the stack was started from (scripts/e2e.sh).
const envFile = process.env.E2E_ENV_FILE ?? '/dev/null';
const attachmentBytes = Buffer.from([0x00, 0x1f, 0x80, 0xff]);
let cookie;

function docker(...args) {
  return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

function compose(...args) {
  return docker('compose', '-p', project, '--env-file', envFile, '-f', composeFile, ...args);
}

async function request(path, method = 'GET', body, headers = {}) {
  const response = await fetch(`${base}/api${path}`, {
    method,
    headers: { ...(cookie ? { cookie } : {}), ...headers },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  assert(response.ok, `${method} ${path} returned ${response.status}`);
  return response;
}

async function json(path, data) {
  const response =
    data === undefined
      ? await request(path)
      : await request(path, 'POST', JSON.stringify(data), { 'content-type': 'application/json' });
  return response.json();
}

async function until(description, check) {
  const deadline = Date.now() + 120_000;
  let lastError;
  do {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(250);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`, { cause: lastError });
}

async function login() {
  await until('server login', async () => {
    const response = await request(
      '/auth/login',
      'POST',
      JSON.stringify({ email: 'admin@example.com', password: 'e2e-password-123' }),
      { 'content-type': 'application/json' },
    );
    cookie = response.headers.get('set-cookie')?.split(';')[0];
    return cookie;
  });
}

async function events(id) {
  const page = await json(`/sessions/${id}/events?limit=1000`);
  assert.equal(page.hasMore, false);
  return page.events;
}

async function status(id, value) {
  return until(`session ${value}`, async () => (await json(`/sessions/${id}`)).status === value);
}

function sandbox(session) {
  const name = `orch-sbx-${session.sandboxId}`;
  for (const [kind, ref, format] of [
    ['container', name, '{{json .Config.Labels}}'],
    ['volume', `${name}-data`, '{{json .Labels}}'],
  ]) {
    const labels = JSON.parse(docker(kind, 'inspect', '--format', format, ref));
    assert.equal(labels['orch.managed'], 'true');
    assert.equal(labels['orch.instance'], project);
  }
  return name;
}

async function uploadAttachment() {
  const response = await request('/attachments', 'POST', attachmentBytes, {
    'content-type': 'application/octet-stream',
    'x-attachment-name': 'backup-fixture.bin',
  });
  return response.json();
}

async function source() {
  const recovered = await json('/sessions', { name: 'Restore fixture', driver: 'fake' });
  const lost = await json('/sessions', { name: 'Volume loss fixture', driver: 'fake' });
  await Promise.all([status(recovered.id, 'ready'), status(lost.id, 'ready')]);
  const keepContainer = sandbox(recovered);
  const lostContainer = sandbox(lost);
  const attachment = await uploadAttachment();

  await json(`/sessions/${recovered.id}/prompts`, { text: 'Interrupt this turn' });
  await status(recovered.id, 'waiting_permission');
  const before = await events(recovered.id);

  // Take the monitor offline while keeping the runner alive for the workspace edits.
  compose('kill', '--signal', 'SIGKILL', 'server');
  docker('exec', keepContainer, 'touch', '/data/workspace/recovery-fixture');
  docker('exec', keepContainer, 'rm', '-rf', `/data/runner/sessions/${recovered.id}`);
  docker('restart', '--timeout', '0', keepContainer);
  docker('container', 'rm', '--force', lostContainer);
  docker('volume', 'rm', `${lostContainer}-data`);
  compose('start', 'server');
  await login();

  await status(lost.id, 'crashed');
  assert.equal((await events(lost.id)).at(-1).payload.reason, 'volume_missing');
  await until('buffer recovery', async () =>
    (await events(recovered.id)).find((event) => event.type === 'session.recovering'),
  );
  await status(recovered.id, 'ready');
  docker('exec', keepContainer, 'test', '-f', '/data/workspace/recovery-fixture');
  assert.deepEqual((await events(recovered.id)).slice(0, before.length), before);

  await runAttachmentTurn(recovered.id, attachment.id);
  await json(`/sessions/${recovered.id}/stop`, {});
  await status(recovered.id, 'stopped');
  process.stdout.write(
    JSON.stringify({
      sessionId: recovered.id,
      history: await events(recovered.id),
      attachmentId: attachment.id,
    }),
  );
}

async function runAttachmentTurn(id, attachmentId) {
  const prompt = await json(`/sessions/${id}/prompts`, {
    text: 'Read my file',
    attachmentIds: [attachmentId],
  });
  const turn = await until('new turn waits for permission', async () => {
    const history = await events(id);
    const started = history.find(
      (event) => event.type === 'turn.started' && event.payload.commandId === prompt.commandId,
    );
    return (
      started &&
      history.find(
        (event) =>
          event.type === 'permission.requested' && event.payload.turnId === started.payload.turnId,
      )
    );
  });
  await json(`/sessions/${id}/permissions/${turn.payload.requestId}`, { decision: 'deny' });
  await until('new turn completed', async () =>
    (await events(id)).find(
      (event) => event.type === 'turn.completed' && event.payload.turnId === turn.payload.turnId,
    ),
  );
  const digest = createHash('sha256').update(attachmentBytes).digest('hex');
  const response = (await events(id))
    .filter(
      (event) => event.type === 'assistant.delta' && event.payload.turnId === turn.payload.turnId,
    )
    .map((event) => event.payload.text)
    .join('');
  assert(response.includes(`Read attachment backup-fixture.bin (4 bytes, SHA-256 ${digest})`));
}

async function restored() {
  const fixture = JSON.parse(readFileSync(0, 'utf8'));
  assert.deepEqual(await events(fixture.sessionId), fixture.history);
  assert.equal((await json(`/sessions/${fixture.sessionId}`)).status, 'stopped');

  const newSession = await json('/sessions', { name: 'After restore', driver: 'fake' });
  await status(newSession.id, 'ready');
  await runAttachmentTurn(newSession.id, fixture.attachmentId);
  await uploadAttachment();
  process.stdout.write('e2e: restored the committed timeline and read the restored attachment\n');
}

await login();
if (process.argv[2] === 'source') await source();
else if (process.argv[2] === 'restored') await restored();
else throw new Error('Expected source or restored phase');
