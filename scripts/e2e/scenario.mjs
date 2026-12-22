// End-to-end scenario run by scripts/e2e.sh against a running compose stack.
// Plain Node 24 (fetch, child_process), no dependencies. Every check throws on
// failure; the process exits non-zero.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = mustEnv('E2E_BASE_URL');
const PROJECT = mustEnv('E2E_PROJECT');
const COMPOSE_FILE = mustEnv('E2E_COMPOSE_FILE');
const RESTRICTED_FILE = mustEnv('E2E_RESTRICTED_FILE');
// The env file the stack was started from (scripts/e2e.sh): every compose
// command must resolve the same model.
const ENV_FILE = mustEnv('E2E_ENV_FILE');
const EMAIL = 'admin@example.com';
const PASSWORD = 'e2e-password-123';
const FIXTURE_PROMPT = 'Please check the project and write the scripted timeline fixture';
const REPO = 'https://github.com/octocat/Hello-World.git';

function mustEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function log(message) {
  process.stdout.write(`e2e: ${message}\n`);
}

function assert(condition, message) {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}

/**
 * Waits for a session's `session.ready`. A session that fails while it starts
 * (a fatal `agent.error`: clone, environment, credential, driver) fails the
 * step at once with its code and message, instead of timing out without a
 * reason: the runner's own log goes with its container.
 *
 * @param stream - The session's event stream.
 * @param what - What is waited for, for the messages.
 * @param timeoutMs - Longest wait.
 * @returns The `session.ready` event.
 */
async function waitForReady(stream, what, timeoutMs) {
  const outcome = await waitFor(
    () =>
      stream.find((event) => event.type === 'session.ready') ??
      stream.find(
        (event) =>
          event.type === 'session.failed' ||
          (event.type === 'agent.error' && event.payload.fatal === true),
      ),
    what,
    timeoutMs,
  );
  if (outcome.type === 'session.ready') return outcome;
  const fatal = stream.find(
    (event) => event.type === 'agent.error' && event.payload.fatal === true,
  );
  throw new Error(
    `${what}: the session failed while starting (${fatal?.payload.code ?? outcome.type}: ${
      fatal?.payload.message ?? outcome.payload?.message ?? 'no message'
    })`,
  );
}

async function waitFor(check, what, timeoutMs = 60_000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const value = await check();
      if (value !== undefined && value !== false && value !== null) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ''}`,
      );
    }
    await sleep(intervalMs);
  }
}

function docker(...args) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function dockerOk(...args) {
  try {
    docker(...args);
    return true;
  } catch {
    return false;
  }
}

function compose(...args) {
  return execFileSync(
    'docker',
    ['compose', '-p', PROJECT, '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/**
 * Runs a compose command on the default file plus the restricted egress
 * overlay, with extra variables (compose interpolates them).
 */
function composeRestricted(set, ...args) {
  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      PROJECT,
      '--env-file',
      ENV_FILE,
      '-f',
      COMPOSE_FILE,
      '-f',
      RESTRICTED_FILE,
      ...args,
    ],
    { encoding: 'utf8', env: { ...process.env, ...set }, stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/**
 * Resolves the compose model (read only) with the admin variables replaced
 * by `set`, and returns only the server's two admin variables: the rest of
 * the model holds secrets and is never printed.
 */
function composeAdminEnv(set) {
  const env = { ...process.env, ...set };
  for (const name of ['ORCH_ADMIN_EMAIL', 'ORCH_ADMIN_PASSWORD']) {
    if (!(name in set)) delete env[name];
  }
  const model = JSON.parse(
    execFileSync(
      'docker',
      [
        'compose',
        '-p',
        PROJECT,
        '--env-file',
        ENV_FILE,
        '-f',
        COMPOSE_FILE,
        'config',
        '--format',
        'json',
      ],
      { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 },
    ),
  );
  const { ORCH_ADMIN_EMAIL, ORCH_ADMIN_PASSWORD } = model.services.server.environment;
  return { ORCH_ADMIN_EMAIL, ORCH_ADMIN_PASSWORD };
}

function sandboxImageId() {
  return docker('image', 'inspect', '--format', '{{.Id}}', `${PROJECT}-sandbox:local`);
}

function checkSandbox(container) {
  const volume = `${container}-data`;
  for (const [kind, name, format] of [
    ['container', container, '{{json .Config.Labels}}'],
    ['volume', volume, '{{json .Labels}}'],
  ]) {
    const labels = JSON.parse(docker(kind, 'inspect', '--format', format, name));
    assert(labels?.['orch.managed'] === 'true', `${kind} ${name} is managed`);
    assert(labels?.['orch.instance'] === PROJECT, `${kind} ${name} belongs to ${PROJECT}`);
    log(`${kind} ${name} (orch.managed=true, orch.instance=${PROJECT})`);
  }
  assert(
    docker('container', 'inspect', '--format', '{{.Image}}', container) === sandboxImageId(),
    'sandbox uses the e2e image',
  );
  if (process.env.ORCH_SANDBOX_PROFILE === 'hardened') {
    docker(
      'exec',
      container,
      'sh',
      '-ec',
      `if sudo -n true; then exit 1; fi
       test "$(awk '/^CapEff:/ {print $2}' /proc/self/status)" = 0000000000000000
       test "$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status)" = 1`,
    );
    log('hardened sandbox refuses sudo and has no effective capabilities');
    return;
  }
  const rawCapability = docker(
    'exec',
    container,
    'sudo',
    '-n',
    'node',
    '-e',
    String.raw`const status = require('node:fs').readFileSync('/proc/self/status', 'utf8');
     const netRaw = 1n << 13n;
     const effective = BigInt('0x' + status.match(/^CapEff:\s+([0-9a-f]+)$/m)[1]);
     const bounding = BigInt('0x' + status.match(/^CapBnd:\s+([0-9a-f]+)$/m)[1]);
     console.log(String((effective | bounding) & netRaw));`,
  );
  assert(rawCapability === '0', 'sandbox root lacks NET_RAW in effective and bounding sets');
}

class Client {
  cookie = '';

  async request(method, path, body) {
    return fetch(`${BASE}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.cookie ? { cookie: this.cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async json(method, path, body, expected = [200, 201, 202]) {
    const response = await this.request(method, path, body);
    const text = await response.text();
    if (!expected.includes(response.status)) {
      throw new Error(`${method} ${path} -> ${response.status}: ${text.slice(0, 500)}`);
    }
    return text ? JSON.parse(text) : undefined;
  }

  async login(password = PASSWORD) {
    const response = await this.request('POST', '/api/auth/login', { email: EMAIL, password });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    return response.status;
  }

  session(id) {
    return this.json('GET', `/api/sessions/${id}`);
  }

  async allEvents(id) {
    const events = [];
    let after = 0;
    for (;;) {
      const page = await this.json('GET', `/api/sessions/${id}/events?after=${after}&limit=1000`);
      events.push(...page.events);
      after = page.nextAfter;
      if (!page.hasMore) return events;
    }
  }
}

/** Minimal SSE client over fetch that records session events in arrival order. */
class Stream {
  events = [];
  statuses = [];
  #controller = new AbortController();

  constructor(client, sessionId, lastEventId) {
    this.done = this.#run(client, sessionId, lastEventId);
  }

  async #run(client, sessionId, lastEventId) {
    try {
      const response = await fetch(`${BASE}/api/sessions/${sessionId}/stream`, {
        headers: {
          cookie: client.cookie,
          accept: 'text/event-stream',
          ...(lastEventId === undefined ? {} : { 'last-event-id': String(lastEventId) }),
        },
        signal: this.#controller.signal,
      });
      if (response.status !== 200) throw new Error(`SSE status ${response.status}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let event = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (!data) continue;
          if (event === 'session-event') this.events.push(JSON.parse(data));
          if (event === 'status') this.statuses.push(JSON.parse(data));
        }
      }
    } catch {
      // aborted or connection lost (server restart)
    }
  }

  find(predicate) {
    return this.events.find(predicate);
  }

  close() {
    this.#controller.abort();
  }
}

/** Minimal reader of the project stream (`/api/projects/:scope/stream`): frames in arrival order. */
class ProjectStream {
  frames = [];
  #controller = new AbortController();

  constructor(client, scope) {
    this.done = this.#run(client, scope);
  }

  async #run(client, scope) {
    try {
      const response = await fetch(`${BASE}/api/projects/${scope}/stream`, {
        headers: { cookie: client.cookie, accept: 'text/event-stream' },
        signal: this.#controller.signal,
      });
      if (response.status !== 200) throw new Error(`project stream status ${response.status}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += value;
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let event = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (data) this.frames.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {
      // aborted
    }
  }

  of(event) {
    return this.frames.filter((frame) => frame.event === event).map((frame) => frame.data);
  }

  session(id, predicate) {
    return this.of('session').find((frame) => frame.session.id === id && predicate(frame));
  }

  close() {
    this.#controller.abort();
  }
}

/** Cards of a board, flattened, with their column. */
function boardCards(board) {
  return board.columns.flatMap((column) => column.cards);
}

/**
 * Projects: create a project, start a worker in it, follow it on the board and
 * the project stream, pin and archive it, then remove it.
 */
async function projectsFlow(client) {
  const project = await client.json('POST', '/api/projects', {
    name: 'e2e project',
    repoUrl: REPO,
  });
  assert(
    project.defaultBranch === 'master',
    `default branch read from HEAD: ${project.defaultBranch}`,
  );
  assert(project.branchPrefix === 'orch' && project.color.startsWith('#'), 'project defaults');
  const listed = await client.json('GET', '/api/projects');
  assert(
    listed.some((p) => p.id === project.id),
    'project listed',
  );
  const stream = new ProjectStream(client, project.id);
  await waitFor(() => stream.of('snapshot').length === 1, 'project snapshot');
  assert(stream.of('snapshot')[0].sessions.length === 0, 'empty project snapshot');

  const servePreview =
    "require('node:http').createServer((_req,res)=>res.end('e2e preview')).listen(5173,'127.0.0.1')";
  const startPreview = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(servePreview)}],{detached:true,stdio:'ignore'}).unref()`;
  await client.json('PATCH', `/api/projects/${project.id}`, {
    settings: {
      scripts: {
        setup: [
          {
            name: 'Start preview fixture',
            command: `node -e '${startPreview.replaceAll("'", "'\\''")}'`,
          },
        ],
      },
    },
  });

  const worker = await client.json('POST', '/api/sessions', {
    name: 'E2E worker',
    projectId: project.id,
    title: 'End-to-end worker',
  });
  assert(worker.repoUrl === REPO, 'worker clones the project repository');
  assert(worker.branch === 'orch/e2e-worker/root', `worker branch ${worker.branch}`);
  await waitFor(() => stream.session(worker.id, () => true), 'worker on the project stream');
  log(`projects: created project ${project.id} and worker ${worker.id} (${worker.branch})`);

  const card = await waitFor(
    async () => {
      const board = await client.json('GET', `/api/projects/${project.id}/board`);
      return boardCards(board).find((c) => c.sessionId === worker.id && c.state === 'idle');
    },
    'worker idle on the board',
    180_000,
    500,
  );
  assert(card.stage === 'building' && card.title === 'End-to-end worker', 'card in Building');
  await waitFor(
    () => stream.session(worker.id, (frame) => frame.session.activity === 'idle'),
    'idle activity on the project stream',
  );
  log('projects: the worker is idle on the board and the project stream');
  await devPreview(client, worker.id);

  const pinned = await client.json('PATCH', `/api/sessions/${worker.id}`, { pinned: true });
  assert(pinned.pinnedAt, 'pinned');
  await waitFor(
    () => stream.session(worker.id, (frame) => frame.session.pinnedAt !== null),
    'pin on the project stream',
  );
  const archived = await client.json('PATCH', `/api/sessions/${worker.id}`, { archived: true });
  assert(archived.archivedAt && archived.status === 'ready', 'archived, still running');
  const archiveFrame = await waitFor(
    () => stream.session(worker.id, (frame) => frame.session.archivedAt !== null),
    'archive on the project stream',
  );
  assert(archiveFrame.archivedSessionCount === 1, 'archived count');
  const board = await client.json('GET', `/api/projects/${project.id}/board`);
  assert(boardCards(board).length === 0, 'archived worker left the board');
  const archivedList = await client.json(
    'GET',
    `/api/sessions?projectId=${project.id}&archived=true`,
  );
  assert(archivedList.length === 1 && archivedList[0].id === worker.id, 'archived list');
  log('projects: pinned, then archived (off the board, in the archived list)');

  await client.json('POST', `/api/sessions/${worker.id}/stop`);
  await waitFor(
    async () => (await client.session(worker.id)).status === 'stopped',
    'worker stopped',
    90_000,
  );
  assert((await client.request('DELETE', `/api/sessions/${worker.id}`)).status === 204, 'delete');
  const removed = await waitFor(
    () => stream.of('session-removed').find((frame) => frame.sessionId === worker.id),
    'session-removed on the project stream',
  );
  assert(removed.archivedSessionCount === 0, 'archived count after delete');
  await client.json('PATCH', `/api/projects/${project.id}`, { archived: true });
  await waitFor(
    () => stream.of('project').some((p) => p.archivedAt !== null),
    'project archive on the stream',
  );
  stream.close();
  log('projects: stopped and deleted the worker, archived the project');
}

/** Exercises a shared Git repository and two independent fake agent conversations. */
async function sharedSandboxFlow(client) {
  const project = await client.json('POST', '/api/projects', {
    name: 'e2e shared sandbox',
    repoUrl: REPO,
    defaultBranch: 'master',
  });
  const primaryBranch = `${project.branchPrefix}/shared-primary/root`;
  await client.json('PATCH', `/api/projects/${project.id}`, {
    settings: {
      scripts: {
        setup: [
          {
            name: 'Verify the shared Git repository',
            command: [
              `if [ "$(git branch --show-current)" = '${primaryBranch}' ]; then`,
              '  printf "%s\n" committed-by-primary > shared-commit.txt',
              '  git add shared-commit.txt && git commit -m "Create shared commit"',
              'else',
              '  test ! -e shared-commit.txt &&',
              `  test "$(git show '${primaryBranch}:shared-commit.txt')" = committed-by-primary`,
              'fi',
            ].join('\n'),
          },
        ],
      },
    },
  });
  const primary = await client.json('POST', '/api/sessions', {
    name: 'shared primary',
    projectId: project.id,
  });
  const streams = [new Stream(client, primary.id)];
  try {
    const first = await waitForReady(streams[0], 'shared primary ready with its commit', 180_000);
    const secondary = await client.json('POST', '/api/sessions', {
      name: 'shared secondary',
      projectId: project.id,
      shareSandboxWithSessionId: primary.id,
    });
    assert(secondary.sandboxId === primary.sandboxId, 'sessions share one sandbox');
    const secondStream = new Stream(client, secondary.id);
    streams.push(secondStream);
    const second = await waitForReady(
      secondStream,
      'shared secondary reads the first branch',
      90_000,
    );
    assert(
      first.payload.workdir !== second.payload.workdir,
      'sessions have separate Git worktrees',
    );
    await Promise.all([
      runTurn(client, streams[0], primary.id, 'First shared session', 'allow'),
      runTurn(client, secondStream, secondary.id, 'Second shared session', 'allow'),
    ]);
    await client.json('POST', `/api/sessions/${primary.id}/stop`);
    await waitFor(
      async () => (await client.session(primary.id)).status === 'stopped',
      'first shared session stopped',
      90_000,
    );
    assert(
      (await client.session(secondary.id)).sandbox?.status === 'running',
      'shared sandbox stays running',
    );
    await client.json('POST', `/api/sessions/${secondary.id}/stop`);
    await waitFor(
      async () => (await client.session(secondary.id)).status === 'stopped',
      'last shared session stopped',
      90_000,
    );
    for (const id of [primary.id, secondary.id]) {
      assert(
        (await client.request('DELETE', `/api/sessions/${id}`)).status === 204,
        'delete shared session',
      );
    }
    await client.json('PATCH', `/api/projects/${project.id}`, { archived: true });
    log('shared sandbox: both agents answered and the second checkout read the first branch');
  } finally {
    for (const stream of streams) stream.close();
  }
}

/** Fetches the project script's dev server through its isolated preview origin. */
async function devPreview(client, sessionId) {
  const path = `/api/sessions/${sessionId}/preview`;
  await waitFor(
    async () => (await client.json('GET', `${path}/ports`)).ports.includes(5173),
    'dev-server port',
  );
  const { url } = await client.json('POST', `${path}/grants`, { port: 5173 });
  const preview = new URL(url);
  assert(
    preview.hostname.endsWith('.localhost') && preview.origin !== BASE,
    'isolated preview origin',
  );
  // The host-side Node client connects to loopback directly. Unlike fetch,
  // node:http preserves the virtual host the browser would use.
  const fetchPreview = (route, cookie) =>
    new Promise((resolve, reject) => {
      const request = httpRequest(
        {
          hostname: '127.0.0.1',
          port: Number(preview.port),
          path: route,
          headers: { host: preview.host, ...(cookie ? { cookie } : {}) },
        },
        (response) => {
          const chunks = [];
          response.on('data', (data) => chunks.push(data));
          response.on('error', reject);
          response.on('end', () =>
            resolve({
              status: response.statusCode,
              headers: response.headers,
              body: Buffer.concat(chunks).toString(),
            }),
          );
        },
      );
      request.on('error', reject);
      request.end();
    });
  const anonymous = await fetchPreview('/');
  assert(anonymous.status === 401, `preview refuses anonymous traffic (HTTP ${anonymous.status})`);
  const exchange = await fetchPreview(preview.pathname + preview.search);
  assert(exchange.status === 303 && exchange.headers.location === '/', 'preview grant exchange');
  const cookie = exchange.headers['set-cookie']?.[0]?.split(';')[0];
  assert(cookie, 'preview cookie issued');
  const response = await fetchPreview('/', cookie);
  assert(
    response.status === 200 && response.body === 'e2e preview',
    `preview serves sandbox response (HTTP ${response.status})`,
  );
  assert(
    (await fetchPreview(preview.pathname + preview.search)).status === 401,
    'preview grant consumed',
  );
  log('preview: served a sandbox dev server through a one-use grant on its separate origin');
}

/**
 * A permanent project conversation survives the fake agent's sandbox stop
 * and restart. Clear archives its transcript and reserves a dormant chat.
 */
async function orchestratorFlow(client) {
  const project = await client.json('POST', '/api/projects', {
    name: 'e2e orchestrator',
    repoUrl: REPO,
    defaultBranch: 'master',
  });
  const path = `/api/projects/${project.id}/orchestrator`;
  const empty = await client.json('GET', path);
  assert(empty.projectId === project.id && empty.session === null, 'no session before open');
  assert(
    empty.suggestions.length === 4 && empty.suggestions.every((s) => s.id && s.label && s.prompt),
    'the home lists the suggestions',
  );

  const opened = await client.json('POST', `${path}/open`, {});
  const reserved = opened.session;
  assert(
    reserved.role === 'orchestrator' &&
      reserved.projectId === project.id &&
      reserved.sandboxId === null &&
      reserved.lastSeq === 0,
    'first open reserves a dormant conversation',
  );
  const first = await client.json('POST', path, {
    sessionId: reserved.id,
    approvalMode: 'auto',
  });
  const created = first.session;
  assert(
    created.id === reserved.id && created.sandboxId !== null && created.approvalMode === 'auto',
    'start uses the reserved id and the first prompt settings',
  );
  const duplicate = await client.request('POST', '/api/sessions', {
    name: 'second lead',
    projectId: project.id,
    role: 'orchestrator',
  });
  assert(duplicate.status === 409, `a second conversation is refused: ${duplicate.status}`);

  await waitFor(
    async () => (await client.session(created.id)).status === 'ready',
    'orchestrator session ready',
    180_000,
    500,
  );
  const stream = new ProjectStream(client, project.id);
  await waitFor(() => stream.of('snapshot').length === 1, 'orchestrator project snapshot');
  assert(stream.of('snapshot')[0].sessions.length === 0, 'project stream omits the conversation');
  const board = await client.json('GET', `/api/projects/${project.id}/board`);
  assert(boardCards(board).length === 0, 'the conversation is absent from the board');
  stream.close();

  await client.json('POST', `/api/sessions/${created.id}/stop`);
  await waitFor(
    async () => (await client.session(created.id)).status === 'stopped',
    'orchestrator sandbox stopped',
    90_000,
  );
  const stopped = (await client.json('GET', path)).session;
  assert(stopped.id === created.id && stopped.status === 'stopped', 'stop keeps the conversation');
  const restarted = (await client.json('POST', path, { sessionId: created.id })).session;
  assert(
    restarted.id === created.id && restarted.sandboxId !== created.sandboxId,
    'same conversation restarts',
  );
  await waitFor(
    async () => (await client.session(created.id)).status === 'ready',
    'orchestrator ready in the replacement sandbox',
    180_000,
    500,
  );
  const historyPath = `/api/sessions/${created.id}/events`;
  const before = (await client.json('GET', historyPath)).events;
  assert(
    before.some((event) => event.type === 'session.restarted'),
    'restart is in the event log',
  );
  const cleared = (await client.json('POST', `${path}/clear`, { sessionId: created.id })).session;
  assert(
    cleared.id !== created.id && cleared.sandboxId === null,
    'clear opens a fresh dormant chat',
  );
  const archive = await client.json('GET', `${path}/archive`);
  assert(archive[0]?.sessionId === created.id, 'cleared conversation appears in History');
  const after = (await client.json('GET', historyPath)).events;
  assert(
    JSON.stringify(after.slice(0, before.length)) === JSON.stringify(before),
    'archived history is retained',
  );
  await waitFor(
    async () => (await client.session(created.id)).status === 'stopped',
    'archived conversation sandbox stopped',
    90_000,
  );
  await client.json('PATCH', `/api/projects/${project.id}`, { archived: true });
  log('orchestrator: reserved, started, restarted, and archived one project conversation');
}

/**
 * A viewer of a session's browser: the WebSocket the Browser panel opens,
 * with the login cookie. Records the server's text messages and decodes the
 * binary frames by the layout of docs/protocol.md, "Frames".
 */
class Viewer {
  texts = [];
  frames = [];
  closed = false;

  constructor(client, sessionId) {
    this.socket = new WebSocket(
      `${BASE.replace(/^http/, 'ws')}/api/sessions/${sessionId}/browser/stream`,
      { headers: { cookie: client.cookie } },
    );
    this.socket.binaryType = 'arraybuffer';
    this.socket.onmessage = (event) => {
      if (typeof event.data === 'string') this.texts.push(JSON.parse(event.data));
      else this.frames.push(decodeFrame(new Uint8Array(event.data)));
    };
    this.socket.onclose = () => {
      this.closed = true;
    };
  }

  get ready() {
    return this.texts.find((text) => text.type === 'ready');
  }

  close() {
    this.socket.close();
  }
}

/** Reads a browser frame: kind, version, metadata length, JSON metadata, then the picture. */
function decodeFrame(bytes) {
  assert(bytes[0] === 0x01 && bytes[1] === 1, 'browser frame kind and version');
  const length = (bytes[2] << 8) | bytes[3];
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
  const image = bytes.subarray(4 + length);
  assert(image.length === meta.size, `frame picture has the announced size (${meta.size})`);
  return { meta, image };
}

/**
 * Live browser: the fake agent drives the sandbox's Chromium on a page served
 * inside the sandbox, the user navigates from the "URL bar", and a viewer
 * receives the pictures. Also what the browser must not reach.
 */
async function liveBrowser(client) {
  const created = await client.json('POST', '/api/sessions', { name: 'e2e browser' });
  const sessionId = created.id;
  const container = `orch-sbx-${created.sandboxId}`;
  const path = `/api/sessions/${sessionId}`;
  const stream = new Stream(client, sessionId);
  // agent.models is the last event of the attach: the session can have a browser from then on.
  await waitFor(
    () => stream.find((e) => e.type === 'agent.models'),
    'browser session ready',
    180_000,
  );
  const types = (type) => stream.events.filter((e) => e.type === type);
  const lastNavigated = () => types('browser.navigated').at(-1)?.payload;
  const command = (body) => client.request('POST', `${path}/browser/commands`, body);

  // A viewer attaches before any browser exists: accepted, no picture yet.
  const viewer = new Viewer(client, sessionId);
  await waitFor(() => viewer.ready, 'viewer stream ready');
  assert(viewer.ready.sessionId === sessionId && viewer.frames.length === 0, 'ready, no frame yet');
  // Only the owner, with a login: no cookie, no stream.
  const anonymous = new WebSocket(`${BASE.replace(/^http/, 'ws')}${path}/browser/stream`);
  const refused = await new Promise((resolve) => {
    anonymous.onopen = () => resolve(false);
    anonymous.onerror = () => resolve(true);
  });
  assert(refused, 'viewer stream refuses a client without a login');

  // The agent opens a page it serves inside the sandbox, types, clicks, follows a link.
  const { commandId } = await client.json('POST', `${path}/prompts`, { text: 'browse' });
  const completed = await waitFor(
    () => stream.find((e) => e.type === 'turn.completed'),
    'browsing turn completed',
    180_000,
  );
  assert(
    completed.payload.stopReason === 'end_turn',
    `browsing turn ${completed.payload.stopReason}`,
  );
  assert(
    stream.find((e) => e.type === 'user.message' && e.payload.commandId === commandId),
    'prompt',
  );
  const opened = types('browser.opened')[0];
  assert(opened?.payload.viewport.width === 1280, 'browser.opened with its viewport');
  const calls = types('tool.call').map((e) => e.payload.input.command);
  const results = types('tool.result');
  assert(
    calls.length === 8 && calls[0].startsWith('orch-browser open http://127.0.0.1:'),
    `tool calls ${calls}`,
  );
  assert(
    results.every((e) => e.payload.status === 'completed'),
    `every orch-browser command succeeded: ${results.map((e) => `${e.payload.status} ${e.payload.output}`).join(' | ')}`,
  );
  assert(
    results[4].payload.output.includes('Hello, sandbox!'),
    'the page answered the typed text and the click',
  );
  const browsing = types('browser.agent_browsing');
  assert(
    browsing.length === 2 && browsing[0].payload.active && !browsing[1].payload.active,
    'agent browsing on, then off',
  );
  assert(browsing[1].seq < completed.seq, '"agent is browsing" turns off before the turn ends');
  const agentPage = await waitFor(
    () => (lastNavigated()?.title === 'Fake agent page: done' ? lastNavigated() : undefined),
    'browser.navigated for the page the agent ended on',
  );
  assert(
    agentPage.source === 'agent' && /^http:\/\/127\.0\.0\.1:\d+\/done$/.test(agentPage.url),
    'navigated by the agent',
  );

  // At least one frame reached the viewer, through the runner and the server.
  await waitFor(() => viewer.frames.length >= 1, 'a frame on the viewer stream');
  const sizes = viewer.frames.map((frame) => frame.image.length);
  for (const { meta, image } of viewer.frames) {
    assert(
      meta.sessionId === sessionId && meta.streamId === viewer.ready.streamId,
      'frame of this stream',
    );
    assert(meta.format === 'jpeg' && image[0] === 0xff && image[1] === 0xd8, 'frame is a JPEG');
    assert(meta.viewport.width === 1280 && meta.viewport.height === 800, 'frame viewport');
    assert(image.length <= 512 * 1024, 'frame within the size limit');
  }
  assert(
    viewer.frames.every(
      (frame, index) => index === 0 || frame.meta.seq > viewer.frames[index - 1].meta.seq,
    ),
    'frame seq increases',
  );
  assert(
    viewer.frames.some((frame) => frame.meta.url.endsWith('/done')),
    'a frame of the last page',
  );
  log(
    `9. agent browsed a page served in the sandbox; ${viewer.frames.length} frames on the viewer stream (${Math.min(...sizes)}-${Math.max(...sizes)} bytes)`,
  );

  // The user's URL bar: the stack's own server, as the sandbox reaches it.
  const before = viewer.frames.length;
  assert(
    (await command({ op: 'navigate', url: 'http://server:3000/api/health' })).status === 204,
    'navigate',
  );
  const userPage = await waitFor(
    () => (lastNavigated()?.url === 'http://server:3000/api/health' ? lastNavigated() : undefined),
    'browser.navigated for the user',
  );
  assert(userPage.source === 'user' && userPage.canGoBack, 'navigated by the user');
  await waitFor(
    () =>
      viewer.frames
        .slice(before)
        .some((frame) => frame.meta.url === 'http://server:3000/api/health'),
    'a frame of the page the user opened',
  );
  assert((await command({ op: 'back' })).status === 204, 'back');
  await waitFor(
    () => lastNavigated()?.url.endsWith('/done') && lastNavigated().canGoForward,
    'back to the agent page',
  );
  // Refused, never repaired: nothing but http and https from the panel.
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'http://user:pw@server:3000/']) {
    const response = await command({ op: 'navigate', url });
    assert(
      response.status === 400 && (await response.json()).code === 'invalid_request',
      `refused ${url}`,
    );
  }
  log('9a. user navigated, went back; file:, javascript: and credentials refused');

  // What a page in the sandbox's browser must not reach: the Docker socket
  // proxy and Postgres. Not by name (they are on other networks), and not by
  // address either. "Failed" is not enough: an HTTP request to Postgres fails
  // even when Postgres is reachable. The failure must be that of no route
  // (no such name, no answer at all), never a refusal or an answer that is
  // not HTTP, which would mean the host was reached.
  const address = (service) =>
    compose('ps', '-q', service)
      .trim()
      .split('\n')
      .map((id) =>
        docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}', id),
      )
      .join(' ')
      .trim()
      .split(/\s+/);
  const unreachable = [
    'http://socket-proxy:2375/version',
    'http://postgres:5432/',
    ...address('socket-proxy').map((ip) => `http://${ip}:2375/version`),
    ...address('postgres').map((ip) => `http://${ip}:5432/`),
  ];
  assert(unreachable.length >= 4, `addresses of the proxy and the database (${unreachable})`);
  for (const url of unreachable) {
    const response = await command({ op: 'navigate', url });
    const body = response.status === 204 ? {} : await response.json();
    assert(
      response.status === 422 &&
        body.code === 'navigation_failed' &&
        /did not answer within|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_TIMED_OUT|ERR_ADDRESS_UNREACHABLE|ERR_NETWORK_UNREACHABLE/.test(
          body.message,
        ),
      `the sandbox's browser must not reach ${url} (got ${response.status} ${body.message ?? ''})`,
    );
  }
  log(
    `9b. the sandbox's browser cannot reach the socket proxy or Postgres (${unreachable.length} addresses)`,
  );

  // The last viewer leaves; the session stops; nothing of the browser is left.
  viewer.close();
  await client.json('POST', `${path}/stop`);
  await waitFor(
    async () => (await client.session(sessionId)).status === 'stopped',
    'browser session stopped',
    90_000,
  );
  const history = await client.allEvents(sessionId);
  assertContiguous(history, 'browser session history');
  assert(
    !history.some((e) => e.type === 'browser.closed'),
    'a session that ends closes its browser without an event',
  );
  assert(!dockerOk('container', 'inspect', container), 'browser session container removed');
  assert((await client.request('DELETE', path)).status === 204, 'delete browser session');
  stream.close();
  log('9c. browser session stopped and deleted');
}

function assertContiguous(events, what) {
  events.forEach((event, index) => {
    assert(event.seq === index + 1, `${what}: expected seq ${index + 1}, got ${event.seq}`);
  });
}

/** Events of one turn, from turn.started to turn.completed included. */
function turnEvents(events, turnId) {
  return events.filter((event) => event.payload && event.payload.turnId === turnId);
}

// The agent credential (a dummy token generated by scripts/e2e.sh) on a
// claude-code session. Its sandbox runs the default image, which has no
// agent CLI, so no agent ever runs: the runner fetches the credential
// (sealed to its sandbox's key) and opens it before Setup, then reports the
// driver unavailable. The credential is never in the container's
// configuration (`docker inspect`), an event or a server log line.
async function agentCredentialFlow(client) {
  const credential = mustEnv('E2E_AGENT_CREDENTIAL');
  const drivers = await client.json('GET', '/api/drivers');
  assert(
    drivers.find((driver) => driver.id === 'claude-code')?.available === true,
    'claude-code is available with the dummy token',
  );
  const created = await client.json('POST', '/api/sessions', {
    name: 'e2e agent credential',
    driver: 'claude-code',
  });
  const container = `orch-sbx-${created.sandboxId}`;
  // The configuration is fixed at creation: inspect as soon as it exists.
  const inspected = await waitFor(
    () => {
      try {
        return docker('container', 'inspect', container);
      } catch {
        return undefined;
      }
    },
    'agent credential sandbox container',
    120_000,
    100,
  );
  const [details] = JSON.parse(inspected);
  assert(
    details.Image === sandboxImageId(),
    'the credential sandbox uses the e2e image without an agent CLI',
  );
  assert(
    details.Config.Env.some((entry) => entry.startsWith('ORCH_RUNNER_TOKEN=')),
    'docker inspect shows the container environment',
  );
  assert(details.Config.Env.includes('ORCH_SERVER_URL=wss://server:3443'), 'runner dials TLS');
  assert(
    details.Config.Env.some((entry) =>
      entry.startsWith('ORCH_RUNNER_CA_CERT=-----BEGIN CERTIFICATE-----'),
    ),
    'sandbox trusts the internal runner CA',
  );
  assert(
    !details.Config.Env.some((entry) => entry.startsWith('CLAUDE_CODE_OAUTH_TOKEN=')),
    'no Claude token in the container environment',
  );
  // The key the server seals the credential to: the token itself only
  // crosses the sandbox network sealed.
  assert(
    details.Config.Env.some((entry) => entry.startsWith('ORCH_AGENT_CREDENTIAL_KEY=')),
    'the sandbox has its agent credential key',
  );
  assert(!inspected.includes(credential), 'the credential is nowhere in docker inspect');

  const failure = await waitFor(
    async () =>
      (await client.allEvents(created.id)).find(
        (event) => event.type === 'agent.error' && event.payload.fatal,
      ),
    'agent start failure',
    120_000,
  );
  // An unavailable credential fails earlier, with agent_credential_*.
  assert(
    failure.payload.code === 'driver_unavailable',
    `the runner got the credential, then found no CLI (${failure.payload.code})`,
  );
  await waitFor(
    async () => (await client.session(created.id)).status === 'failed',
    'agent credential session failed',
    60_000,
  );
  const served = compose('logs', '--no-color', 'server')
    .split('\n')
    .filter((line) => line.includes('agent credential served') && line.includes(created.id));
  assert(
    served.length === 1 && served[0].includes('"names":["CLAUDE_CODE_OAUTH_TOKEN"]'),
    'the server served the token once, to this session',
  );
  assert(
    !JSON.stringify(await client.allEvents(created.id)).includes(credential),
    'the credential is in no event',
  );
  assert(
    !compose('logs', '--no-color', 'server').includes(credential),
    'the credential is in no server log line',
  );
  assert(
    (await client.request('DELETE', `/api/sessions/${created.id}`)).status === 204,
    'delete the agent credential session',
  );
  log('10. agent credential: fetched at agent start, not in docker inspect, events or logs');
}

// Restricted network egress (docs/docker.md, "Network egress"): the stack is
// switched to restricted mode, and a sandbox reaches a local web server under
// an allowed name through the egress proxy, is refused another name (403, and
// a network.denied event in its session) and has no direct route. Local test
// servers only: the allowed hosts replace the built-in list, set the way an
// administrator does (Settings › Network): the stack's first start imported
// ORCH_EGRESS_ALLOWLIST for good, and a value set afterwards is ignored with
// a warning.
async function restrictedEgressFlow(client) {
  const web = `${PROJECT}-egress-web`;
  const hostListener = `${PROJECT}-egress-host`;
  const egressNetwork = `${PROJECT}_egress`;
  const restrictedNetwork = `${PROJECT}-sandboxes-restricted`;
  const allowed = 'allowed.e2e.test:8080';
  const restricted = {
    // Set after the first start: ignored (Settings › Network decides).
    ORCH_EGRESS_ALLOWLIST: allowed,
    // The test server's address is private, like every Docker network's.
    ORCH_EGRESS_PRIVATE_NETWORKS: '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16',
  };
  const up = ['up', '-d', '--no-deps', '--no-build', '--pull', 'never'];
  // What the first start imported: open mode passes no ORCH_EGRESS_ALLOWLIST,
  // so a fresh installation has the built-in list alone.
  const first = await client.json('GET', '/api/settings/network');
  assert(
    first.source === 'default' &&
      first.allowedHosts.builtIn === true &&
      first.allowedHosts.rules.length === 0 &&
      first.egressMode === 'open',
    `allowed hosts after the first start: ${JSON.stringify(first.allowedHosts)} (${first.source})`,
  );
  // The default stack (open mode) creates nothing of restricted egress.
  assert(!dockerOk('network', 'inspect', restrictedNetwork), 'no restricted network in open mode');
  assert(
    !dockerOk('container', 'inspect', `${PROJECT}-egress-proxy-1`),
    'no egress proxy in open mode',
  );
  composeRestricted(restricted, ...up, 'server', 'egress-proxy');
  docker(
    'run',
    '-d',
    '--name',
    web,
    '--label',
    'orch.managed=true',
    '--label',
    `orch.instance=${PROJECT}`,
    '--label',
    'orch.role=e2e-egress-target',
    '--network',
    egressNetwork,
    '--network-alias',
    'allowed.e2e.test',
    '--network-alias',
    'denied.e2e.test',
    '--entrypoint',
    'node',
    `${PROJECT}-sandbox:local`,
    '-e',
    "require('node:http').createServer((q, s) => s.end(`egress ok ${q.headers.host} ${q.url}`)).listen(8080)",
  );
  try {
    await waitHealthy();
    // The variable changed after the import: ignored, and the operator is told
    // where the setting went.
    const ignored = compose('logs', '--no-color', 'server')
      .split('\n')
      .find((line) => line.includes('environment variables ignored'));
    assert(
      ignored?.includes('ORCH_EGRESS_ALLOWLIST') && ignored.includes('Settings › Network'),
      'a changed ORCH_EGRESS_ALLOWLIST is reported as ignored, naming its page',
    );
    const kept = await client.json('GET', '/api/settings/network');
    assert(
      kept.egressMode === 'restricted' &&
        JSON.stringify(kept.allowedHosts) === JSON.stringify(first.allowedHosts),
      `allowed hosts kept after the restart: ${JSON.stringify(kept.allowedHosts)}`,
    );
    const saved = await client.json('PUT', '/api/settings/network', {
      allowedHosts: { builtIn: false, rules: [allowed] },
    });
    assert(
      saved.source === 'user' &&
        JSON.stringify(saved.allowedHosts.rules) === JSON.stringify([allowed]),
      `allowed hosts saved: ${JSON.stringify(saved.allowedHosts)}`,
    );
    const created = await client.json('POST', '/api/sessions', { name: 'e2e restricted egress' });
    const container = `orch-sbx-${created.sandboxId}`;
    await waitFor(
      async () => (await client.session(created.id)).status === 'ready',
      'restricted session ready (runner reached the server directly)',
      180_000,
    );
    checkSandbox(container);
    const networks = Object.keys(
      JSON.parse(docker('inspect', '-f', '{{json .NetworkSettings.Networks}}', container)),
    );
    assert(
      JSON.stringify(networks) === JSON.stringify([restrictedNetwork]),
      `restricted sandbox networks ${networks.join(',')}`,
    );
    const env = JSON.parse(docker('inspect', '-f', '{{json .Config.Env}}', container));
    assert(env.includes('HTTPS_PROXY=http://egress-proxy:3128'), 'sandbox has the proxy variables');

    const run = (script) => docker('exec', container, 'node', '-e', script);
    const fetched = run(
      "fetch('http://allowed.e2e.test:8080/through-proxy').then(async (r) => console.log(r.status, await r.text()))",
    );
    assert(
      fetched === '200 egress ok allowed.e2e.test:8080 /through-proxy',
      `allowed host through the proxy: ${fetched}`,
    );
    const connect = (target) =>
      run(
        `const r = require('node:http').request({ host: 'egress-proxy', port: 3128, method: 'CONNECT', path: '${target}' });
         r.on('connect', (res, socket) => { console.log(res.statusCode); socket.destroy(); }); r.end();`,
      );
    assert(connect('allowed.e2e.test:8080') === '200', 'CONNECT to the allowed host');
    assert(connect('denied.e2e.test:8080') === '403', 'CONNECT to a denied host is refused');
    const denied = run(
      "fetch('http://denied.e2e.test:8080/').then((r) => console.log('status', r.status), (e) => console.log('refused', e.message))",
    );
    assert(!denied.startsWith('status 200'), `denied host refused: ${denied}`);
    const webAddress = docker(
      'inspect',
      '-f',
      `{{(index .NetworkSettings.Networks "${egressNetwork}").IPAddress}}`,
      web,
    );
    const direct = run(
      `const s = require('node:net').connect(8080, '${webAddress}');
       s.setTimeout(3000, () => { console.log('no route'); process.exit(0); });
       s.on('connect', () => { console.log('connected'); process.exit(0); });
       s.on('error', (e) => { console.log('no route', e.code); process.exit(0); });`,
    );
    assert(direct.startsWith('no route'), `no direct route out: ${direct}`);
    // No address of the Docker host on the restricted bridge: a service in
    // the host's network namespace, listening on every address, is out of
    // reach (Linux engines give an internal bridge such an address unless
    // its gateway mode is isolated).
    const options = JSON.parse(
      docker('network', 'inspect', '-f', '{{json .Options}}', restrictedNetwork),
    );
    assert(
      options['com.docker.network.bridge.gateway_mode_ipv4'] === 'isolated',
      'restricted network has an isolated gateway',
    );
    const gateways = JSON.parse(
      docker('network', 'inspect', '-f', '{{json .IPAM.Config}}', restrictedNetwork),
    );
    const subnet = gateways[0]?.Subnet ?? '';
    const firstHost = subnet.replace(/\.0\/\d+$/, '.1');
    docker(
      'run',
      '-d',
      '--name',
      hostListener,
      '--label',
      'orch.managed=true',
      '--label',
      `orch.instance=${PROJECT}`,
      '--label',
      'orch.role=e2e-egress-target',
      '--network',
      'host',
      '--entrypoint',
      'node',
      `${PROJECT}-sandbox:local`,
      '-e',
      "const s = require('node:http').createServer((q, r) => r.end('host')); s.listen(0, '0.0.0.0', () => console.log(s.address().port));",
    );
    const hostPort = await waitFor(() => {
      const port = Number(docker('logs', hostListener).trim());
      return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
    }, 'host listener port');
    const toHost = run(
      `const s = require('node:net').connect(${hostPort}, '${firstHost}');
       s.setTimeout(3000, () => { console.log('unreachable timeout'); process.exit(0); });
       s.on('connect', () => { console.log('reached'); process.exit(0); });
       s.on('error', (e) => { console.log('unreachable', e.code); process.exit(0); });`,
    );
    assert(
      toHost.startsWith('unreachable'),
      `host listener out of reach at ${firstHost}: ${toHost}`,
    );
    const decisionStatus = run(
      `fetch('http://server:3000/api/egress/decisions', { method: 'POST', headers: { 'content-type': 'application/json' },
         body: JSON.stringify({ address: '10.0.0.1', host: 'allowed.e2e.test', port: 8080 }) }).then((r) => console.log(r.status))`,
    );
    assert(decisionStatus === '403', `the decision route refuses a sandbox (${decisionStatus})`);
    const notice = await waitFor(
      async () =>
        (await client.allEvents(created.id)).find(
          (e) =>
            e.type === 'network.denied' &&
            e.payload.host === 'denied.e2e.test' &&
            e.payload.port === 8080,
        ),
      'network.denied event',
      30_000,
    );
    assert(
      (await client.allEvents(created.id)).filter((e) => e.type === 'network.denied').length === 1,
      'one notice for the host and port within a minute',
    );
    assert(
      compose('logs', '--no-color', 'server').includes('denied.e2e.test'),
      'the server logged the refusal',
    );
    log(
      `egress: ${container} on ${restrictedNetwork} reached allowed.e2e.test, was refused denied.e2e.test (event seq ${notice.seq}), had no direct route`,
    );
    // A live session is stopped before it is deleted (the route answers 409).
    await client.json('POST', `/api/sessions/${created.id}/stop`);
    await waitFor(
      async () => (await client.session(created.id)).status === 'stopped',
      'restricted session stopped',
      90_000,
    );
    assert(!dockerOk('container', 'inspect', container), 'restricted sandbox container removed');
    assert(
      (await client.request('DELETE', `/api/sessions/${created.id}`)).status === 204,
      'delete the stopped restricted session',
    );
  } finally {
    dockerOk('rm', '-f', web, hostListener);
    await client
      .json('PUT', '/api/settings/network', { allowedHosts: first.allowedHosts })
      .catch(() => undefined);
    composeRestricted(restricted, 'rm', '-s', '-f', 'egress-proxy');
    compose(...up, 'server');
    await waitHealthy();
  }
  log('egress: back to open mode');
}

async function waitHealthy(timeoutMs = 120_000) {
  await waitFor(
    async () => (await fetch(`${BASE}/api/health/ready`)).ok,
    'server readiness',
    timeoutMs,
    500,
  );
}

async function runTurn(client, stream, sessionId, text, decision, attachmentIds = []) {
  const before = stream.events.length;
  const { commandId } = await client.json('POST', `/api/sessions/${sessionId}/prompts`, {
    text,
    attachmentIds,
  });
  const userMessage = await waitFor(
    () => stream.find((e) => e.type === 'user.message' && e.payload.commandId === commandId),
    `user.message for "${text}"`,
  );
  const started = await waitFor(
    () => stream.events.find((e) => e.seq > userMessage.seq && e.type === 'turn.started'),
    'turn.started',
  );
  const turnId = started.payload.turnId;
  const request = await waitFor(
    () => stream.find((e) => e.type === 'permission.requested' && e.payload.turnId === turnId),
    'permission.requested',
    90_000,
  );
  await client.json('POST', `/api/sessions/${sessionId}/permissions/${request.payload.requestId}`, {
    decision,
  });
  const completed = await waitFor(
    () => stream.find((e) => e.type === 'turn.completed' && e.payload.turnId === turnId),
    'turn.completed',
    90_000,
  );
  assert(completed.payload.stopReason === 'end_turn', `stopReason ${completed.payload.stopReason}`);
  return { turnId, events: stream.events.slice(before) };
}

/** Health of the server container as its compose healthcheck reports it. */
function serverContainerHealth() {
  const id = compose('ps', '-q', 'server').trim();
  return id === '' ? '' : docker('inspect', '--format', '{{.State.Health.Status}}', id);
}

async function shutdownSandboxFlow(client, sessionId, sandboxId) {
  const container = `orch-sbx-${sandboxId}`;
  const [id, startedAt] = docker(
    'container',
    'inspect',
    '--format',
    '{{.Id}} {{.State.StartedAt}}',
    container,
  ).split(' ');
  assert(/^[a-f0-9-]{36}$/.test(sandboxId), 'sandbox has a UUID');
  compose('stop', 'server');
  const status = compose(
    'exec',
    '-T',
    'postgres',
    'sh',
    '-c',
    'exec psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1"',
    'sh',
    `select status from sandboxes where id = '${sandboxId}'`,
  ).trim();
  assert(status === 'sleeping', `sandbox is sleeping while the server is stopped (got ${status})`);
  // The provider removes stopped compute, so the daemon's die event holds its exit code.
  const exitCodes = docker(
    'events',
    '--since',
    startedAt,
    '--until',
    new Date(Date.now() + 1_000).toISOString(),
    '--filter',
    `container=${id}`,
    '--filter',
    'event=die',
    '--filter',
    'label=orch.managed=true',
    '--filter',
    `label=orch.instance=${PROJECT}`,
    '--format',
    '{{index .Actor.Attributes "exitCode"}}',
  ).split('\n');
  assert(exitCodes.includes('75'), `sandbox exited suspended (Docker reported ${exitCodes})`);
  assert(!dockerOk('container', 'inspect', container), 'shutdown removed sandbox compute');
  assert(dockerOk('volume', 'inspect', `${container}-data`), 'shutdown kept the workspace volume');

  compose('start', 'server');
  await waitHealthy();
  assert((await client.session(sessionId)).sandbox.status === 'sleeping', 'sandbox stayed asleep');
  const path = `/api/sessions/${sessionId}`;
  const { commandId } = await client.json('POST', `${path}/prompts`, {
    text: 'Continue after shutdown',
  });
  const completed = await waitFor(async () => {
    const history = await client.allEvents(sessionId);
    const turn = history.find(
      (event) => event.type === 'turn.started' && event.payload.commandId === commandId,
    );
    return history.find(
      (event) => event.type === 'turn.completed' && event.payload.turnId === turn?.payload.turnId,
    );
  }, 'turn after a deliberate stack stop');
  assert(completed.payload.stopReason === 'end_turn', 'the resumed turn completed normally');
  assert(
    docker('container', 'inspect', '-f', '{{.Id}}', container) !== id,
    'wake created new compute for the same sandbox',
  );
  log('deliberate stop suspended the sandbox and the next prompt woke it');
}

async function idleSandboxFlow(client) {
  const project = await client.json('POST', '/api/projects', {
    name: 'e2e idle sandbox',
    repoUrl: REPO,
    defaultBranch: 'master',
  });
  await client.json('PATCH', `/api/projects/${project.id}`, {
    settings: { sandboxIdleStopMinutes: 0.1 },
  });
  const session = await client.json('POST', '/api/sessions', {
    name: 'e2e sleep and wake',
    projectId: project.id,
    driver: 'fake',
  });
  const container = `orch-sbx-${session.sandboxId}`;
  const stream = new Stream(client, session.id);
  try {
    await waitForReady(stream, 'idle session ready', 120_000);
    const before = docker('container', 'inspect', '-f', '{{.Id}}', container);
    await client.json('POST', `/api/sessions/${session.id}/prompts`, {
      text: '[fake:remember] sandpiper',
    });
    await waitFor(
      () => stream.find((event) => event.type === 'turn.completed'),
      'first idle-session turn',
    );
    await waitFor(
      async () => (await client.session(session.id)).sandbox.status === 'sleeping',
      'sandbox sleeping',
    );
    assert(!dockerOk('container', 'inspect', container), 'sleep removes the container');
    await client.json('POST', `/api/sessions/${session.id}/prompts`, { text: '[fake:recall]' });
    const restored = await waitFor(
      () =>
        stream.find(
          (event) => event.type === 'session.resume_result' && event.payload.error === null,
        ),
      'conversation restored',
    );
    const completed = await waitFor(
      () => stream.find((event) => event.seq > restored.seq && event.type === 'turn.completed'),
      'turn after wake',
    );
    const events = await client.allEvents(session.id);
    assert(
      events.filter((event) => event.type === 'session.sleeping').length === 1,
      'one sleep event',
    );
    assert(
      events.filter(
        (event) => event.type === 'user.message' && event.payload.text === '[fake:recall]',
      ).length === 1,
      'wake prompt delivered once',
    );
    const reply = events
      .filter(
        (event) =>
          event.type === 'assistant.delta' && event.payload.turnId === completed.payload.turnId,
      )
      .map((event) => event.payload.text)
      .join('');
    assert(completed.payload.stopReason === 'end_turn', 'the resumed turn completed normally');
    assert(reply === 'sandpiper', 'the resumed fake driver remembers its previous turn');
    assert(
      docker('container', 'inspect', '-f', '{{.Id}}', container) !== before,
      'wake creates new compute',
    );
    await client.json('POST', `/api/sessions/${session.id}/stop`);
    await waitFor(
      async () => (await client.session(session.id)).status === 'stopped',
      'woken session stopped',
    );
    assert(
      (await client.request('DELETE', `/api/sessions/${session.id}`)).status === 204,
      'delete woken session',
    );
  } finally {
    stream.close();
  }
  log('idle sandbox: compute removed and conversation restored on the same volume');
}

async function main() {
  await waitHealthy(300_000);

  // Probes, and no metrics unless configured.
  assert((await fetch(`${BASE}/api/health/live`)).ok, 'liveness probe');
  assert((await fetch(`${BASE}/api/metrics`)).status === 404, 'metrics are not served by default');
  await waitFor(
    () => (serverContainerHealth() === 'healthy' ? true : undefined),
    'the compose healthcheck to report the server healthy',
    60_000,
    1_000,
  );
  log('0. probes: live, ready, compose healthcheck healthy; no metrics by default');

  // The stack started from an env file of the release before the environment
  // cleanup (legacy.env). Compose still passes the variables that left the
  // environment; the server applies the one that file changed and says, by
  // name, that it is deprecated. Defaults written out are not reported.
  const startLog = compose('logs', '--no-color', 'server').split('\n');
  const deprecated = startLog.find((line) => line.includes('environment variables deprecated'));
  assert(
    deprecated?.includes('ORCH_RUNNER_CLOCK_SKEW_SECONDS') &&
      !deprecated.includes('ORCH_MAX_USER_STREAMS'),
    'the constant the legacy env file changed is reported as deprecated, and no other',
  );
  assert(
    !startLog.some(
      (line) =>
        line.includes('environment variables not valid') ||
        line.includes('environment variables refused'),
    ),
    'no value of the legacy env file is refused',
  );
  log('0b. started from the env file of the previous release');

  // 1. Log in as the seeded admin.
  const client = new Client();
  assert((await client.login('wrong-password')) === 401, 'wrong password is refused');
  assert((await client.login()) === 200, 'admin login');
  const me = await client.json('GET', '/api/auth/me');
  assert(me.email === EMAIL, 'me');
  log('1. logged in');

  // The admin is seeded from the environment: first-run setup stays closed
  // and no setup token was printed.
  const setup = await (await fetch(`${BASE}/api/setup`)).json();
  assert(JSON.stringify(setup) === '{"needed":false}', `setup status ${JSON.stringify(setup)}`);
  const setupAttempt = await new Client().request('POST', '/api/setup', {
    token: 'e2e-not-a-setup-token',
    email: 'second@example.com',
    password: 'e2e-second-password',
  });
  assert(
    setupAttempt.status === 409,
    `setup refused once an account exists (${setupAttempt.status})`,
  );
  assert(!compose('logs', '--no-color', 'server').includes('FIRST-RUN SETUP'), 'no setup token');
  // Compose selects setup mode only when both admin variables are left out;
  // one set alone gets the other's former default, as before setup existed.
  for (const [set, expected] of [
    [{}, { ORCH_ADMIN_EMAIL: '', ORCH_ADMIN_PASSWORD: '' }],
    [
      { ORCH_ADMIN_PASSWORD: 'e2e-only-password' },
      { ORCH_ADMIN_EMAIL: 'admin@example.com', ORCH_ADMIN_PASSWORD: 'e2e-only-password' },
    ],
    [
      { ORCH_ADMIN_EMAIL: 'only@example.com' },
      { ORCH_ADMIN_EMAIL: 'only@example.com', ORCH_ADMIN_PASSWORD: 'change-me-now' },
    ],
  ]) {
    const actual = composeAdminEnv(set);
    assert(
      JSON.stringify(actual) === JSON.stringify(expected),
      `compose admin variables with ${Object.keys(set).join(' and ') || 'neither'} set`,
    );
  }
  log('1b. first-run setup closed (environment seeding)');

  // The SPA and the PWA manifest are served.
  const index = await fetch(`${BASE}/sessions/anything`);
  assert(
    index.ok && (await index.text()).includes('<div id="root"'),
    'SPA fallback serves index.html',
  );
  assert((await fetch(`${BASE}/manifest.webmanifest`)).ok, 'manifest served');

  // 2. Create a session with a public repository.
  const created = await client.json('POST', '/api/sessions', {
    name: 'e2e session',
    repoUrl: REPO,
  });
  const sessionId = created.id;
  const sandboxId = created.sandboxId;
  const container = `orch-sbx-${sandboxId}`;
  log(`2. created session ${sessionId}`);

  // 3. A sandbox container starts and its runner connects.
  const stream = new Stream(client, sessionId);
  await waitForReady(stream, 'session.ready', 180_000);
  const detail = await client.session(sessionId);
  assert(detail.sandbox.status === 'running', `sandbox status ${detail.sandbox.status}`);
  assert(detail.sandbox.runnerConnected, 'runner connected');
  assert(docker('inspect', '-f', '{{.State.Running}}', container) === 'true', 'container running');
  checkSandbox(container);
  const workspace = stream.find((e) => e.type === 'workspace.ready');
  assert(workspace?.payload.commit, 'repository cloned');
  log(
    `3. sandbox ${container} running, runner connected, repo cloned at ${workspace.payload.commit.slice(0, 8)}`,
  );

  // Preview the public repository through the fake driver's runner.
  const workspaceApi = `/api/sessions/${sessionId}/workspace`;
  const tree = await client.json('GET', `${workspaceApi}/tree`);
  assert(
    tree.entries.some(
      (entry) => entry.name === 'README' && entry.type === 'file' && entry.git === 'clean',
    ),
    'workspace lists the tracked README',
  );
  const file = await client.json('GET', `${workspaceApi}/file?path=README`);
  assert(
    file.kind === 'text' && file.content.includes('Hello World'),
    'workspace previews the README',
  );
  const git = await client.json('GET', `${workspaceApi}/git`);
  assert(
    git.isRepository && git.headCommit === workspace.payload.commit,
    'workspace reports cloned HEAD',
  );
  log('3a. listed the workspace, previewed README and checked Git state');

  // 4 + 5. Prompt, stream the scripted reply, approve the permission request.
  const turn1 = await runTurn(client, stream, sessionId, FIXTURE_PROMPT, 'allow');
  const types1 = turn1.events.map((e) => e.type);
  assert(types1.filter((t) => t === 'assistant.delta').length >= 5, 'streamed message chunks');
  assert(types1.includes('tool.call') && types1.includes('tool.result'), 'tool call with result');
  const plan = turn1.events.filter((e) => e.type === 'plan.updated').at(-1);
  assert(
    plan?.payload.entries.every((step) => step.status === 'completed'),
    'finished plan',
  );
  const firstCall = turn1.events.find((e) => e.type === 'tool.call');
  const titleUpdate = turn1.events.find((e) => e.type === 'tool.updated');
  assert(
    titleUpdate?.payload.toolCallId === firstCall.payload.toolCallId &&
      titleUpdate.payload.title === 'List files in the workspace',
    'tool title updated',
  );
  const files = turn1.events.find((e) => e.type === 'files.changed');
  assert(
    files?.payload.turnId === turn1.turnId &&
      files.payload.files.some(
        (file) =>
          file.path.startsWith('fake-timeline-') &&
          file.path.endsWith('.txt') &&
          file.change === 'added' &&
          file.added === 1,
      ) &&
      files.seq < turn1.events.find((e) => e.type === 'turn.completed').seq,
    'workspace file change precedes turn completion',
  );
  const listing = turn1.events.find(
    (e) => e.type === 'tool.result' && e.payload.status === 'completed',
  );
  assert(listing.payload.output.includes('README'), 'tool result lists the cloned repository');
  const resolved1 = turn1.events.find((e) => e.type === 'permission.resolved');
  assert(resolved1.payload.decision === 'allow', 'permission allowed');
  const commandResult = turn1.events.filter((e) => e.type === 'tool.result').at(-1);
  assert(
    commandResult.payload.status === 'completed' &&
      commandResult.payload.output.includes('hello from the sandbox'),
    'approved command ran in the sandbox',
  );
  log(`4-5. turn 1 streamed ${types1.length} events, permission allowed, command ran`);

  const attachmentBytes = Buffer.from([0x00, 0x1f, 0x80, 0xff]);
  const uploaded = await fetch(`${BASE}/api/attachments`, {
    method: 'POST',
    headers: {
      cookie: client.cookie,
      'content-type': 'application/octet-stream',
      'x-attachment-name': 'sample.bin',
    },
    body: attachmentBytes,
  });
  assert(uploaded.status === 201, `attachment upload returned ${uploaded.status}`);
  const attachment = await uploaded.json();
  const turn2 = await runTurn(client, stream, sessionId, 'Try again', 'deny', [attachment.id]);
  const digest = createHash('sha256').update(attachmentBytes).digest('hex');
  assert(
    turn2.events.find((e) => e.type === 'user.message').payload.attachments?.[0]?.id ===
      attachment.id,
    'prompt attachment appears in the timeline',
  );
  const turn2Text = turn2.events
    .filter((e) => e.type === 'assistant.delta')
    .map((e) => e.payload.text)
    .join('');
  assert(
    turn2Text.includes(`Read attachment sample.bin (4 bytes, SHA-256 ${digest})`),
    'fake agent read the uploaded bytes',
  );
  assert(
    turn2.events.find((e) => e.type === 'permission.resolved').payload.decision === 'deny',
    'permission denied',
  );
  assert(
    turn2.events.filter((e) => e.type === 'tool.result').at(-1).payload.status === 'failed',
    'denied command did not run',
  );
  log('5. turn 2 denied and the turn continued to completion');

  // 6. Reload / another device: full history, and resume after Last-Event-ID.
  const other = new Client();
  assert((await other.login()) === 200, 'second device login');
  const history = await other.allEvents(sessionId);
  assertContiguous(history, 'history');
  assert(history.length === stream.events.length, 'history matches what the live stream delivered');
  const resumeFrom = history.length - 5;
  const resumed = new Stream(other, sessionId, resumeFrom);
  await waitFor(() => resumed.events.length === 5, 'resumed stream');
  assert(resumed.events[0].seq === resumeFrom + 1, 'resume starts after Last-Event-ID');
  resumed.close();
  log(`6. another device sees ${history.length} events; Last-Event-ID resume works`);

  // 7. Crash the server during a running turn and verify it survives a restart.
  const { commandId } = await client.json('POST', `/api/sessions/${sessionId}/prompts`, {
    text: FIXTURE_PROMPT,
  });
  const userMessage = await waitFor(
    () => stream.find((e) => e.type === 'user.message' && e.payload.commandId === commandId),
    'turn 3 user.message',
  );
  const started3 = await waitFor(
    () => stream.events.find((e) => e.seq > userMessage.seq && e.type === 'turn.started'),
    'turn 3 started',
  );
  await waitFor(
    () => stream.events.some((e) => e.seq > started3.seq && e.type === 'assistant.delta'),
    'turn 3 streaming',
  );
  const lastSeenBeforeRestart = stream.events.at(-1).seq;
  const computeBeforeCrash = docker('container', 'inspect', '-f', '{{.Id}}', container);
  log(`7. killing the server at seq ${lastSeenBeforeRestart} while turn 3 runs`);
  compose('kill', '--signal', 'SIGKILL', 'server');
  compose('start', 'server');
  await waitHealthy();
  assert(
    docker('container', 'inspect', '-f', '{{.Id}}', container) === computeBeforeCrash,
    'the sandbox survived the server crash',
  );
  stream.close();
  const afterRestart = new Stream(client, sessionId, lastSeenBeforeRestart);
  const turnId3 = started3.payload.turnId;
  const request3 = await waitFor(
    async () => {
      const events = await client.allEvents(sessionId);
      return events.find((e) => e.type === 'permission.requested' && e.payload.turnId === turnId3);
    },
    'turn 3 permission request after restart',
    120_000,
    500,
  );
  await client.json(
    'POST',
    `/api/sessions/${sessionId}/permissions/${request3.payload.requestId}`,
    {
      decision: 'allow',
    },
  );
  await waitFor(
    () => afterRestart.find((e) => e.type === 'turn.completed' && e.payload.turnId === turnId3),
    'turn 3 completed after restart',
    120_000,
  );
  const final = await client.allEvents(sessionId);
  assertContiguous(final, 'history after restart');
  const seqs = new Set(final.map((e) => e.seq));
  assert(seqs.size === final.length, 'no duplicate events');
  const turn3 = turnEvents(final, turnId3);
  const turn1Stored = turnEvents(final, turn1.turnId);
  assert(
    JSON.stringify(turn3.map((e) => e.type)) === JSON.stringify(turn1Stored.map((e) => e.type)),
    `turn 3 has the same event sequence as turn 1 (${turn3.length} vs ${turn1Stored.length} events)`,
  );
  const streamedAfter = [
    ...stream.events.filter((e) => e.seq <= lastSeenBeforeRestart),
    ...afterRestart.events,
  ];
  assert(
    streamedAfter.map((e) => e.seq).join(',') === final.map((e) => e.seq).join(','),
    'live stream before + after restart (resumed by Last-Event-ID) equals the stored history',
  );
  afterRestart.close();
  log(
    `7. after the restart: ${final.length} contiguous events, turn 3 complete, no loss, no duplicate`,
  );

  // Keep the first turn waiting while the next two prompts enter the queue.
  const path = `/api/sessions/${sessionId}`;
  const held = await client.json('POST', `${path}/prompts`, { text: 'Hold this turn' });
  const heldTurn = await waitFor(async () => {
    return (await client.allEvents(sessionId)).find(
      (e) => e.type === 'turn.started' && e.payload.commandId === held.commandId,
    );
  }, 'held turn started');
  const heldRequest = await waitFor(async () => {
    return (await client.allEvents(sessionId)).find(
      (e) => e.type === 'permission.requested' && e.payload.turnId === heldTurn.payload.turnId,
    );
  }, 'held turn permission');
  const dropped = await client.json('POST', `${path}/prompts`, {
    text: 'Cancel this queued prompt',
  });
  const kept = await client.json('POST', `${path}/prompts`, { text: 'Run this queued prompt' });
  await waitFor(async () => {
    const history = await client.allEvents(sessionId);
    return [dropped, kept].every(({ commandId }) =>
      history.some((e) => e.type === 'user.message' && e.payload.commandId === commandId),
    );
  }, 'both prompts queued');
  await client.json('DELETE', `${path}/prompts/${dropped.commandId}`);
  const settings = await client.json('POST', `${path}/config`, {
    model: 'fake-reasoning',
    effort: 'high',
    approvalMode: 'auto_approve',
  });
  await waitFor(async () => {
    const history = await client.allEvents(sessionId);
    return (
      history.some(
        (e) =>
          e.type === 'prompt.cancelled' &&
          e.payload.commandId === dropped.commandId &&
          e.payload.reason === 'user',
      ) &&
      history.some(
        (e) =>
          e.type === 'session.configured' &&
          e.payload.commandId === settings.commandId &&
          e.payload.model === 'fake-reasoning',
      )
    );
  }, 'queued cancellation and configuration');
  await client.json('POST', `${path}/cancel`);
  const keptTurn = await waitFor(async () => {
    return (await client.allEvents(sessionId)).find(
      (e) => e.type === 'turn.started' && e.payload.commandId === kept.commandId,
    );
  }, 'surviving queued turn');
  const composerHistory = await waitFor(async () => {
    const history = await client.allEvents(sessionId);
    return history.some(
      (e) => e.type === 'turn.completed' && e.payload.turnId === keptTurn.payload.turnId,
    )
      ? history
      : undefined;
  }, 'surviving queued turn completes');
  assert(
    !composerHistory.some(
      (e) => e.type === 'turn.started' && e.payload.commandId === dropped.commandId,
    ),
    'dropped prompt never started',
  );
  assert(
    composerHistory.some(
      (e) =>
        e.type === 'turn.completed' &&
        e.payload.turnId === heldTurn.payload.turnId &&
        e.payload.stopReason === 'cancelled',
    ),
    'held turn was cancelled',
  );
  assert(
    composerHistory.some(
      (e) =>
        e.type === 'permission.resolved' &&
        e.payload.requestId === heldRequest.payload.requestId &&
        e.payload.source === 'cancelled',
    ),
    'waiting permission was cancelled',
  );
  assert(
    composerHistory.some(
      (e) =>
        e.type === 'permission.resolved' &&
        e.payload.turnId === keptTurn.payload.turnId &&
        e.payload.source === 'approval_mode' &&
        e.payload.decision === 'allow',
    ),
    'next turn was auto-approved',
  );
  assert(
    composerHistory.some(
      (e) => e.type === 'agent.models' && e.payload.currentModelId === 'fake-reasoning',
    ),
    'agent reported the selected model',
  );
  const catalog = await client.json('GET', '/api/drivers');
  assert(
    catalog.find((driver) => driver.id === 'fake')?.modelsSource === 'reported',
    'catalog returns the reported models',
  );
  assert(
    (await client.session(sessionId)).status === 'ready',
    'turn cancellation kept the session alive',
  );
  log('composer queue, cancellation, model change and automatic approval verified');

  await shutdownSandboxFlow(client, sessionId, sandboxId);

  // 8. Stop the session: the container is removed, the volume kept until delete.
  const volume = `${container}-data`;
  await client.json('POST', `/api/sessions/${sessionId}/stop`);
  await waitFor(
    async () => (await client.session(sessionId)).status === 'stopped',
    'stopped',
    90_000,
  );
  const stopped = await client.allEvents(sessionId);
  assert(
    stopped.some((e) => e.type === 'session.detached'),
    'runner detached before stop',
  );
  assert(stopped.at(-1).type === 'session.stopped', 'stopped event is last');
  assert(!dockerOk('container', 'inspect', container), 'container removed');
  assert(dockerOk('volume', 'inspect', volume), 'volume kept after stop');
  assert((await client.request('DELETE', `/api/sessions/${sessionId}`)).status === 204, 'delete');
  assert(!dockerOk('volume', 'inspect', volume), 'volume removed on delete');
  log('8. stopped: container removed; deleted: volume removed');

  // 9. Live browser.
  await liveBrowser(client);

  // Extra: a sandbox that dies is detected and the session shows as crashed.
  const crashing = await client.json('POST', '/api/sessions', { name: 'e2e crash' });
  const crashContainer = `orch-sbx-${crashing.sandboxId}`;
  await waitFor(
    async () => (await client.session(crashing.id)).status === 'ready',
    'crash session ready',
    120_000,
  );
  checkSandbox(crashContainer);
  docker('kill', crashContainer);
  const crashed = await waitFor(
    async () => {
      const session = await client.session(crashing.id);
      return session.status === 'crashed' ? session : undefined;
    },
    'crash detected',
    30_000,
  );
  assert(crashed.sandbox.status === 'crashed', 'sandbox crashed');
  const crashEvent = (await client.allEvents(crashing.id)).at(-1);
  assert(crashEvent.type === 'session.crashed', 'crash event recorded');
  assert(
    crashEvent.payload.reason === 'container_exited',
    `crash reason ${crashEvent.payload.reason}`,
  );
  assert(
    (await client.request('DELETE', `/api/sessions/${crashing.id}`)).status === 204,
    'delete crashed',
  );
  assert(!dockerOk('container', 'inspect', crashContainer), 'crashed container removed on delete');
  log(`extra: killed sandbox detected as crashed (exit code ${crashEvent.payload.exitCode})`);

  await idleSandboxFlow(client);
  await projectsFlow(client);
  await sharedSandboxFlow(client);
  await orchestratorFlow(client);
  await agentCredentialFlow(client);
  await restrictedEgressFlow(client);
}

main().catch((error) => {
  process.stderr.write(`e2e: ${error.stack ?? error}\n`);
  process.exit(1);
});
