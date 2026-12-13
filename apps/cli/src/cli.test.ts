import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP_SLUG } from '@app/protocol';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCli } from './cli.js';

const token = 'scripted-cli-credential';
const id = '1fa6eae9-9db6-49bb-b59e-3c11bbd9fbdd';
const projectId = '6973c89d-865e-4ab9-a958-3c5a6bf6addc';
const ts = '2026-12-13T10:00:00.000Z';
const me = { id, email: 'cli@example.com' };
const repoUrl = 'https://example.com/team/repo.git';
const branch = 'workers/verify/root';
const session = {
  id,
  name: 'verify',
  status: 'ready',
  driver: 'fake',
  repoUrl,
  sandboxId: null,
  lastSeq: 2,
  createdAt: ts,
  updatedAt: ts,
  branch,
  projectId,
  sandbox: null,
};
const project = {
  id: projectId,
  name: 'Project',
  repoUrl,
  defaultBranch: 'main',
  branchPrefix: 'workers',
  color: '#000000',
  initial: 'P',
  createdAt: ts,
  updatedAt: ts,
};
const first = {
  seq: 1,
  type: 'session.ready',
  payload: { workdir: '/tmp/workspace', driver: 'fake', runnerVersion: '1' },
  ts,
};
const second = { ...first, seq: 2 };
const command = { commandId: id, mayBeCancelledOnStop: true };

interface Request {
  method?: string;
  url?: string;
  authorization?: string;
  cursor?: string;
  body?: unknown;
}

interface Reply {
  status?: number;
  json?: unknown;
  sse?: string;
}

const requests: Request[] = [];
const cleanups: (() => void)[] = [];
let temp: string;

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), 'orch-cli-'));
  requests.length = 0;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  await rm(temp, { recursive: true, force: true });
});

async function requestOf(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return {
    method: req.method,
    url: req.url,
    authorization: req.headers.authorization,
    cursor: req.headers['last-event-id']?.toString(),
    body: bytes.length === 0 ? undefined : JSON.parse(bytes.toString()),
  };
}

async function serve(...replies: Reply[]): Promise<string> {
  const queue = [...replies];
  const server = createServer((req, res) => {
    void requestOf(req)
      .then((request) => {
        requests.push(request);
        const reply = queue.shift() ?? { status: 500, json: { message: 'Unexpected request' } };
        res.statusCode = reply.status ?? 200;
        if (reply.sse !== undefined) {
          res.setHeader('content-type', 'text/event-stream');
          res.end(reply.sse);
        } else {
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(reply.json));
        }
      })
      .catch(() => {
        res.statusCode = 500;
        res.end();
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing test port');
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${address.port}`;
}

async function invoke(args: string[], env: NodeJS.ProcessEnv = {}, cwd = temp) {
  let stdout = '';
  let stderr = '';
  const exit = await runCli(args, {
    env: { XDG_CONFIG_HOME: temp, ...env },
    cwd,
    readToken: () => Promise.resolve(token),
    writeOut: (chunk) => {
      stdout += chunk;
      return Promise.resolve();
    },
    writeError: (chunk) => {
      stderr += chunk;
      return Promise.resolve();
    },
    signal: AbortSignal.timeout(6000),
  });
  return { exit, stdout, stderr };
}

function request(method: string, url: string, body?: unknown, cursor?: string): Request {
  return { method, url, authorization: `Bearer ${token}`, body, cursor };
}

it('prints the version and handles invalid arguments without leaking the token', async () => {
  const version = await invoke(['--json', 'version']);
  expect(version).toMatchObject({ exit: 0, stdout: '{"version":"0.0.0"}\n', stderr: '' });
  const result = await invoke(['whoami', `--${token}`, '--json'], { ORCH_TOKEN: token });
  expect(result).toMatchObject({ exit: 2, stdout: '' });
  expect(result.stderr).toMatch(/"error"/);
  expect(result.stderr).not.toContain(token);
});

it('logs in, stores credentials at mode 0600, applies environment overrides and logs out', async () => {
  const url = await serve({ json: me }, { json: me });
  const login = await invoke(['login', url, '--json']);
  expect(login).toEqual({ exit: 0, stdout: `${JSON.stringify(me)}\n`, stderr: '' });
  const file = join(temp, APP_SLUG, 'credentials.json');
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ url, token });
  expect(await invoke(['whoami'])).toEqual({ exit: 0, stdout: 'cli@example.com\n', stderr: '' });
  expect(requests).toEqual([request('GET', '/api/auth/me'), request('GET', '/api/auth/me')]);

  const alternate = await serve({ json: { ...me, email: 'override@example.com' } });
  const overridden = await invoke(['whoami', '--json'], {
    ORCH_URL: alternate,
    ORCH_TOKEN: 'alternate-credential',
  });
  expect(overridden.stdout).toContain('override@example.com');
  expect(requests.at(-1)?.authorization).toBe('Bearer alternate-credential');
  expect(await invoke(['logout', '--json'])).toEqual({
    exit: 0,
    stdout: '{"loggedOut":true}\n',
    stderr: '',
  });
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await invoke(['whoami', '--json'])).exit).toBe(3);
});

it('prefers the explicit login URL to ORCH_URL and uses the environment as a fallback', async () => {
  const url = await serve({ json: me });
  const fallback = await serve({ json: { ...me, email: 'fallback@example.com' } });
  const env = { ORCH_URL: fallback, ORCH_TOKEN: 'fallback-credential' };

  expect(await invoke(['login', url], env)).toEqual({
    exit: 0,
    stdout: 'cli@example.com\n',
    stderr: '',
  });
  expect(requests).toEqual([request('GET', '/api/auth/me')]);
  const file = join(temp, APP_SLUG, 'credentials.json');
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ url, token });
  expect(await invoke(['login'], env)).toEqual({
    exit: 0,
    stdout: 'fallback@example.com\n',
    stderr: '',
  });
  expect(requests.at(-1)?.authorization).toBe(`Bearer ${env.ORCH_TOKEN}`);
});

it('keeps the saved login token on its own server when only ORCH_URL is set', async () => {
  const url = await serve({ json: me }, { json: me });
  const alternate = await serve({ json: { ...me, email: 'alternate@example.com' } });

  expect((await invoke(['login', url])).exit).toBe(0);
  expect((await invoke(['whoami'], { ORCH_URL: url })).exit).toBe(0);
  expect(await invoke(['whoami'], { ORCH_URL: alternate })).toMatchObject({
    exit: 3,
    stdout: '',
  });
  expect(requests).toEqual([request('GET', '/api/auth/me'), request('GET', '/api/auth/me')]);
});

it('rejects expired login without replacing saved credentials and reports HTTP errors', async () => {
  const directory = join(temp, APP_SLUG);
  await mkdir(directory);
  const file = join(directory, 'credentials.json');
  const existing = JSON.stringify({ url: 'https://old.example.com', token: 'previous-credential' });
  await writeFile(file, existing, { mode: 0o600 });
  const url = await serve(
    { status: 401, json: { statusCode: 401, error: 'Unauthorized', message: token } },
    { status: 403, json: {} },
    { status: 404, json: {} },
    { status: 409, json: { statusCode: 409, error: 'Conflict', message: `Conflict ${token}` } },
  );
  expect((await invoke(['login', url, '--json'])).stderr).toContain('expired');
  expect(await readFile(file, 'utf8')).toBe(existing);
  const env = { ORCH_URL: url, ORCH_TOKEN: token };
  expect((await invoke(['projects', 'list', '--json'], env)).exit).toBe(4);
  expect((await invoke(['sessions', 'show', id, '--json'], env)).exit).toBe(5);
  const conflict = await invoke(['sessions', 'send', id, 'hello', '--json'], env);
  expect(conflict).toMatchObject({
    exit: 1,
    stdout: '',
    stderr: '{"error":"Conflict [redacted]","status":409}\n',
  });
});

it('lists projects and sessions, creates, shows, sends, stops, approves and denies', async () => {
  const url = await serve(
    { json: [project] },
    { json: [session] },
    { status: 201, json: session },
    { json: session },
    { status: 202, json: command },
    { status: 202, json: { ...session, status: 'stopping' } },
    { status: 202, json: command },
    { status: 202, json: command },
  );
  const env = { ORCH_URL: url, ORCH_TOKEN: token };
  const cases: [string[], unknown][] = [
    [['projects', 'list', '--organization', id], [expect.objectContaining({ id: projectId })]],
    [['sessions', 'list', '--project', projectId, '--archived'], [expect.objectContaining({ id })]],
    [
      ['sessions', 'create', 'verify', '--project', projectId, '--title', 'Verify'],
      expect.objectContaining({ id }),
    ],
    [['sessions', 'show', id], expect.objectContaining({ id, branch })],
    [['sessions', 'send', id, 'hello'], command],
    [['sessions', 'stop', id], expect.objectContaining({ status: 'stopping' })],
    [['sessions', 'approve', id, 'a/b', '--option', 'once'], command],
    [['sessions', 'deny', id, 'a/b'], command],
  ];
  for (const [args, expected] of cases) {
    const { exit, stdout, stderr } = await invoke([...args, '--json'], env);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: '' });
    expect(JSON.parse(stdout)).toEqual(expected);
  }
  expect(requests).toEqual([
    request('GET', `/api/projects?organizationId=${id}`),
    request('GET', `/api/sessions?projectId=${projectId}&archived=true`),
    request('POST', '/api/sessions', { name: 'verify', projectId, title: 'Verify' }),
    request('GET', `/api/sessions/${id}`),
    request('POST', `/api/sessions/${id}/prompts`, { text: 'hello' }),
    request('POST', `/api/sessions/${id}/stop`),
    request('POST', `/api/sessions/${id}/permissions/a%2Fb`, {
      decision: 'allow',
      optionId: 'once',
    }),
    request('POST', `/api/sessions/${id}/permissions/a%2Fb`, { decision: 'deny' }),
  ]);
});

it('prints paged history and live NDJSON while resuming after each completed event', async () => {
  const wire = (event: typeof first) =>
    `event: session-event\nid: ${event.seq.toString()}\ndata: ${JSON.stringify(event)}\n\n`;
  const url = await serve(
    { json: { events: [first], nextAfter: 1, hasMore: true } },
    { json: { events: [second], nextAfter: 2, hasMore: false } },
    { sse: `retry: 100\n\n${wire(first)}` },
    { sse: wire(second) },
    { status: 204 },
  );
  const env = { ORCH_URL: url, ORCH_TOKEN: token };
  const history = await invoke(['sessions', 'logs', id], env);
  expect(history.exit).toBe(0);
  expect(history.stdout).toBe(
    [first, second]
      .map((event) => `${event.seq.toString()}  session.ready  ${JSON.stringify(event.payload)}\n`)
      .join(''),
  );
  const follow = await invoke(['sessions', 'logs', id, '--follow', '--json'], env);
  expect(follow).toEqual({
    exit: 0,
    stdout: `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`,
    stderr: '',
  });
  expect(requests).toEqual([
    request('GET', `/api/sessions/${id}/events?after=0`),
    request('GET', `/api/sessions/${id}/events?after=1`),
    ...['0', '1', '2'].map((cursor) =>
      request('GET', `/api/sessions/${id}/stream`, undefined, cursor),
    ),
  ]);
});

it('strips terminal controls in text and redacts echoed credentials in JSON', async () => {
  const poisoned = { ...me, email: `\u001b[31m${token}` };
  const split = { ...me, email: `${token.slice(0, 3)}\u0000${token.slice(3)}` };
  const url = await serve({ json: poisoned }, { json: poisoned }, { json: split });
  const env = { ORCH_URL: url, ORCH_TOKEN: token };
  expect((await invoke(['whoami'], env)).stdout).toBe('[redacted]\n');
  expect((await invoke(['whoami', '--json'], env)).stdout).not.toContain(token);
  expect((await invoke(['whoami'], env)).stdout).toBe('[redacted]\n');
});

const customPortRepoUrl = 'https://example.com:8443/team/repo.git';

it.each([
  ['git@example.com:team/repo.git', repoUrl],
  ['ssh://git@example.com:2222/team/repo.git', repoUrl],
  ['git@example.com:team/repo.git', customPortRepoUrl],
  ['ssh://git@example.com:2222/team/repo.git', customPortRepoUrl],
  [customPortRepoUrl, customPortRepoUrl],
])(
  'fetches a matching remote branch via %s for %s and preserves a pre-existing local branch',
  async (remoteUrl, sessionRepoUrl) => {
    const cwd = join(temp, 'local');
    const remotePath = join(temp, 'origin.git');
    await mkdir(cwd);
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    git('init', '-b', 'main');
    git('config', 'user.name', 'CLI Test');
    git('config', 'user.email', 'cli@example.com');
    git('commit', '--allow-empty', '-m', 'main');
    git('clone', '--bare', '.', remotePath);
    git('config', `url.${remotePath}.insteadOf`, remoteUrl);
    git('remote', 'add', 'upstream', remoteUrl);
    git('push', 'upstream', `HEAD:refs/heads/${branch}`);
    const reply = { json: { ...session, repoUrl: sessionRepoUrl } };
    const url = await serve(reply, reply, reply);
    const cliEnv = { ...env, ORCH_URL: url, ORCH_TOKEN: token };
    const args = ['sessions', 'checkout', id, '--remote', 'upstream', '--json'];
    expect(await invoke(args, cliEnv, cwd)).toMatchObject({ exit: 0, stderr: '' });
    expect(git('branch', '--show-current')).toBe(branch);
    git('commit', '--allow-empty', '-m', 'local work');
    const localTip = git('rev-parse', 'HEAD');
    git('switch', 'main');
    git('commit', '--allow-empty', '-m', 'upstream work');
    git('push', 'upstream', `HEAD:refs/heads/${branch}`);
    expect((await invoke(args, cliEnv, cwd)).stdout).toBe(
      `${JSON.stringify({ branch, remote: 'upstream' })}\n`,
    );
    expect(git('rev-parse', 'HEAD')).toBe(localTip);
    expect(git('rev-parse', `refs/remotes/upstream/${branch}`)).not.toBe(localTip);
    const wrongUrl = sessionRepoUrl === repoUrl ? 'https://example.com/team/other.git' : repoUrl;
    git('remote', 'set-url', 'upstream', wrongUrl);
    expect((await invoke(args, cliEnv, cwd)).stderr).toContain('does not match');
    expect(git('rev-parse', 'HEAD')).toBe(localTip);
  },
);
