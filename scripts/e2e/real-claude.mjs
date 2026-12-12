// Real Claude Code check, run by scripts/real-claude-check.sh against a stack
// started with the agents profile and a CLAUDE_CODE_OAUTH_TOKEN in
// .env.secrets. Two real turns in an empty workspace: one where every
// permission is allowed (hello.txt must exist), one where every permission is
// denied (bye.txt must not exist). Prints event summaries, never secrets.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = process.env.E2E_BASE_URL;
const PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const TURN_TIMEOUT_MS = 6 * 60_000;

function log(message) {
  process.stdout.write(`real-claude: ${message}\n`);
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

let cookie = '';
async function api(method, path, body, expected = [200, 201, 202, 204]) {
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(cookie ? { cookie } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!expected.includes(response.status)) {
    throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 300)}`);
  }
  if (method === 'POST' && path === '/api/auth/login') {
    cookie = (response.headers.get('set-cookie') ?? '').split(';')[0];
  }
  return text ? JSON.parse(text) : undefined;
}

async function events(id, after = 0) {
  return (await api('GET', `/api/sessions/${id}/events?after=${after}&limit=1000`)).events;
}

async function waitFor(check, what, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(1000);
  }
}

/** Runs one turn, answering every permission request with `decision`. */
async function turn(id, text, decision) {
  const before = (await events(id)).at(-1).seq;
  const { commandId } = await api('POST', `/api/sessions/${id}/prompts`, { text });
  const answered = new Set();
  const deadline = Date.now() + TURN_TIMEOUT_MS;
  for (;;) {
    const list = await events(id, before);
    for (const event of list) {
      if (event.type === 'permission.requested' && !answered.has(event.payload.requestId)) {
        answered.add(event.payload.requestId);
        log(`  permission "${event.payload.title}" -> ${decision}`);
        await api('POST', `/api/sessions/${id}/permissions/${event.payload.requestId}`, {
          decision,
        });
      }
    }
    const done = list.find((e) => e.type === 'turn.completed');
    if (done) return { events: list, completed: done, commandId };
    const session = await api('GET', `/api/sessions/${id}`);
    if (['crashed', 'failed', 'stopped'].includes(session.status)) {
      throw new Error(`session ${session.status} during the turn`);
    }
    if (Date.now() > deadline) throw new Error('turn timed out');
    await sleep(1000);
  }
}

function summary(list) {
  const counts = {};
  for (const event of list) counts[event.type] = (counts[event.type] ?? 0) + 1;
  const tools = list
    .filter((e) => e.type === 'tool.call' || e.type === 'tool.result' || e.type === 'agent.error')
    .map((e) =>
      e.type === 'tool.call'
        ? `call "${e.payload.title}" (${e.payload.kind})`
        : e.type === 'tool.result'
          ? `result ${e.payload.status}`
          : `error ${e.payload.code}: ${String(e.payload.message).slice(0, 200)}`,
    );
  return `${Object.entries(counts)
    .map(([type, count]) => `${type}×${count}`)
    .join(', ')}\n    ${tools.join('\n    ')}`;
}

function readFileInSandbox(container, path) {
  try {
    return execFileSync('docker', ['exec', container, 'cat', path], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
}

async function main() {
  await waitFor(
    async () => (await fetch(`${BASE}/api/health`).catch(() => null))?.ok,
    'health',
    300_000,
  );
  await api('POST', '/api/auth/login', { email: 'admin@example.com', password: PASSWORD });
  const drivers = await api('GET', '/api/drivers');
  assert(drivers.find((d) => d.id === 'claude-code')?.available, 'claude-code driver available');

  const session = await api('POST', '/api/sessions', {
    name: 'real claude check',
    driver: 'claude-code',
  });
  const container = `orch-sbx-${session.sandboxId}`;
  log(`session ${session.id} in ${container}`);
  const ready = await waitFor(
    async () =>
      (await events(session.id)).find(
        (e) => e.type === 'session.ready' || e.type === 'agent.error',
      ),
    'session.ready',
    300_000,
  );
  assert(
    ready.type === 'session.ready',
    `driver started (got ${ready.type}: ${ready.payload.message ?? ''})`,
  );
  log('ACP handshake done, Claude Code session open');

  const allow = await turn(
    session.id,
    'Create a file named hello.txt containing exactly the word hello. Do nothing else.',
    'allow',
  );
  log(`turn 1 (allow): ${summary(allow.events)}; stop=${allow.completed.payload.stopReason}`);
  assert(
    allow.events.some((e) => e.type === 'assistant.delta'),
    'assistant text streamed',
  );
  assert(
    allow.events.some((e) => e.type === 'tool.call'),
    'tool call reported',
  );
  assert(
    allow.events.some((e) => e.type === 'permission.requested'),
    'permission requested',
  );
  assert(allow.completed.payload.stopReason === 'end_turn', 'turn 1 ended normally');
  const hello = readFileInSandbox(container, '/data/workspace/hello.txt');
  assert(
    hello !== null && hello.trim() === 'hello',
    `hello.txt contains hello (got ${JSON.stringify(hello)})`,
  );
  log('hello.txt exists in the sandbox with "hello"');

  const deny = await turn(
    session.id,
    'Create a file named bye.txt containing exactly the word bye. Do nothing else.',
    'deny',
  );
  log(`turn 2 (deny): ${summary(deny.events)}; stop=${deny.completed.payload.stopReason}`);
  assert(
    deny.events.some((e) => e.type === 'permission.resolved' && e.payload.decision === 'deny'),
    'permission denied',
  );
  assert(
    readFileInSandbox(container, '/data/workspace/bye.txt') === null,
    'bye.txt was not created',
  );
  log('bye.txt does not exist: the denial was honoured');

  // The token must not leak into the runner's logs or the session history.
  const token = readFileSync(process.env.E2E_SECRETS_FILE, 'utf8')
    .split('\n')
    .find((line) => line.startsWith('CLAUDE_CODE_OAUTH_TOKEN='))
    ?.slice('CLAUDE_CODE_OAUTH_TOKEN='.length)
    .trim();
  assert(token, 'token read from the secrets file');
  const runnerLogs = execFileSync('docker', ['logs', container], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert(!runnerLogs.includes(token), 'token absent from the runner logs');
  // The runner fetched it when the agent started: never in the container's configuration.
  const inspected = execFileSync('docker', ['container', 'inspect', container], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert(!inspected.includes(token), 'token absent from docker inspect');
  assert(
    !JSON.stringify(await events(session.id)).includes(token),
    'token absent from the session history',
  );
  log('the token appears neither in docker inspect, the runner logs nor the history');

  await api('POST', `/api/sessions/${session.id}/stop`);
  await waitFor(
    async () => (await api('GET', `/api/sessions/${session.id}`)).status === 'stopped',
    'stop',
    120_000,
  );
  await api('DELETE', `/api/sessions/${session.id}`);
  log('stopped and deleted; 2 real turns used');
}

main().catch((error) => {
  process.stderr.write(`real-claude: ${error.stack ?? error}\n`);
  process.exit(1);
});
