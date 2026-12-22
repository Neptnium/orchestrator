import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { SecretRedactor } from '@app/protocol';
import { afterEach, beforeEach, describe, expect, inject, it } from 'vitest';
import { createLogger } from '../src/log.js';
import {
  executeProviderCli,
  isProviderCliManagementCommand,
  providerCliEnvironment,
  runProviderCli,
} from '../src/tools/provider-cli.js';
import {
  RUNNER_SOCKET_ENV,
  SESSION_ID_ENV,
  type ToolResponse,
} from '../src/tools/tool-protocol.js';
import { ToolServer, type ParsedToolRequest } from '../src/tools/tool-server.js';

it.each(['gh', 'glab'])('loads the %s wrapper from the bundled tools', async (cli) => {
  const run = promisify(execFile);
  await expect(run(process.execPath, [inject('toolsPath'), cli, 'auth'])).rejects.toMatchObject({
    code: 1,
    stderr: `${cli}: the runner supplies temporary credentials. Use the CLI inside a session checkout.\n`,
  });
});

it('allows management words used as arguments to ordinary provider commands', () => {
  expect(isProviderCliManagementCommand(['issue', 'list', '--label', 'config'])).toBe(false);
  expect(isProviderCliManagementCommand(['--repo', 'acme/back', 'issue', 'view', 'token'])).toBe(
    false,
  );
  expect(isProviderCliManagementCommand(['help', 'auth'])).toBe(false);
});

it('blocks management commands even after leading flags and their values', () => {
  for (const command of ['auth', 'config', 'token', 'alias', 'extension', 'extensions']) {
    expect(isProviderCliManagementCommand([command, 'list'])).toBe(true);
    expect(isProviderCliManagementCommand(['-R', 'acme/back', '--', command, 'list'])).toBe(true);
  }
});

it('reports a missing binary as a launch failure', async () => {
  const binary = join(tmpdir(), randomUUID(), 'glab');
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  const code = await executeProviderCli(
    binary,
    ['--version'],
    {},
    new SecretRedactor(),
    output,
    output,
  );
  expect(code).toBe(1);
  expect(chunks.join('')).toContain(`Could not start ${binary}: binary not found.`);
});

it.each([
  ['gh', 'github.com', 'GH_TOKEN'],
  ['gh', 'github.example', 'GH_ENTERPRISE_TOKEN'],
  ['glab', 'gitlab.example', 'GITLAB_TOKEN'],
] as const)(
  'scopes %s credentials to %s and redacts both output streams',
  async (cli, host, key) => {
    const token = 'synthetic-provider-token';
    const environment = providerCliEnvironment(cli, host, 'acme/back', '/tmp/cli-config', token);
    expect(environment[key]).toBe(token);
    expect(Object.values(environment)).toContain(host);
    const redact = new SecretRedactor();
    redact.add(token);
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk.toString());
        done();
      },
    });
    const code = await executeProviderCli(
      process.execPath,
      [
        '-e',
        `
    const token = process.env[${JSON.stringify(key)}];
    process.stdout.write(token.slice(0, 10));
    setTimeout(() => { process.stdout.write(token.slice(10)); process.stderr.write(token); }, 10);
  `,
      ],
      environment,
      redact,
      stream,
      stream,
    );
    expect(code).toBe(0);
    expect(chunks.join('')).toBe('[redacted][redacted]');
    expect(process.env[key]).not.toBe(token);
  },
);

describe('which repository the CLI reaches (several checkouts)', () => {
  const git = promisify(execFile);
  let root: string;
  let socket: string;
  let server: ToolServer;
  let requests: ParsedToolRequest[];
  let answer: (request: ParsedToolRequest) => ToolResponse;
  const ids = { one: randomUUID(), two: randomUUID() };
  const sessionId = randomUUID();

  /** A clone the runner prepared: its origin and its repository id. */
  async function checkout(dir: string, url: string, id: string | null): Promise<void> {
    await mkdir(dir, { recursive: true });
    await git('git', ['init', '-q', dir]);
    await git('git', ['-C', dir, 'remote', 'add', 'origin', url]);
    if (id !== null) await git('git', ['-C', dir, 'config', 'orch.repositoryId', id]);
  }

  /**
   * Runs the wrapper with a fake CLI that prints the repository and whether
   * it got a token.
   */
  async function run(cli: 'gh' | 'glab', args: string[], cwd: string) {
    const binary = join(root, `fake-${cli}.mjs`);
    await writeFile(
      binary,
      `#!${process.execPath}\nconst e = process.env;\nprocess.stdout.write([e.GH_REPO ?? e.GITLAB_REPO, e.GH_TOKEN ?? e.GITLAB_TOKEN ? 'token' : 'none', process.argv.slice(2).join(' ')].join('|'));\n`,
      { mode: 0o755 },
    );
    let stdout = '';
    let stderr = '';
    const sink = (write: (text: string) => void) =>
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          write(chunk.toString());
          done();
        },
      });
    const code = await runProviderCli(cli, args, {
      binary,
      cwd,
      env: { [RUNNER_SOCKET_ENV]: socket, [SESSION_ID_ENV]: sessionId },
      stdout: sink((text) => (stdout += text)),
      stderr: sink((text) => (stderr += text)),
    });
    return { code, stdout, stderr };
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'orch-cli-')));
    socket = join(root, 'tools.sock');
    requests = [];
    answer = () => ({
      exitCode: 0,
      stdout: 'username=x\npassword=synthetic-cli-token\n',
      stderr: '',
    });
    server = await ToolServer.listen(
      socket,
      (request) => {
        requests.push(request);
        return Promise.resolve(answer(request));
      },
      createLogger('silent'),
    );
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const providers = [
    { cli: 'gh', host: 'github.com', one: 'acme/one', two: 'acme/two' },
    { cli: 'glab', host: 'gitlab.com', one: 'acme/one', two: 'acme/team/two' },
  ] as const;

  describe.each(providers)('$cli', ({ cli, host, one, two }) => {
    const workspace = () => join(root, 'workspace');
    beforeEach(async () => {
      await checkout(join(workspace(), 'one'), `https://${host}/${one}.git`, ids.one);
      await checkout(join(workspace(), 'two'), `https://${host}/${two}.git`, ids.two);
    });

    const credentialRequests = () =>
      requests.flatMap((request) =>
        request.tool === 'git-credential'
          ? [{ repositoryId: request.repositoryId, input: request.input }]
          : [],
      );

    it('reaches a session repository named by --repo from the workspace root', async () => {
      for (const flag of ['--repo', '-R']) {
        requests = [];
        const result = await run(cli, [flag, two, 'issue', 'view', '1'], workspace());
        expect(result.code, result.stderr).toBe(0);
        expect(result.stdout.split('|').slice(0, 2)).toEqual([
          cli === 'gh' ? `${host}/${two}` : `https://${host}/${two}`,
          'token',
        ]);
        expect(credentialRequests()).toEqual([
          { repositoryId: ids.two, input: `protocol=https\nhost=${host}\npath=${two}\n` },
        ]);
      }
    });

    it('accepts --repo as a URL and with an equals sign', async () => {
      for (const args of [
        [`--repo=${two}`, 'issue', 'list'],
        ['--repo', `https://${host}/${two}`, 'issue', 'list'],
        ['-R', `${host}/${two}`, 'issue', 'list'],
      ]) {
        requests = [];
        const result = await run(cli, args, workspace());
        expect(result.code, `${args.join(' ')}: ${result.stderr}`).toBe(0);
        expect(credentialRequests().map(({ repositoryId }) => repositoryId)).toEqual([ids.two]);
      }
    });

    it('lists the checkouts from the workspace root without --repo, and asks for nothing', async () => {
      const result = await run(cli, ['issue', 'view', '1'], workspace());
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('not inside a repository');
      expect(result.stderr).toContain(`${one} (one/)`);
      expect(result.stderr).toContain(`${two} (two/)`);
      expect(result.stderr).toContain('--repo');
      expect(requests).toEqual([]);
    });

    it('uses the checkout that holds the current directory', async () => {
      await mkdir(join(workspace(), 'one', 'src'));
      const result = await run(cli, ['issue', 'view', '1'], join(workspace(), 'one', 'src'));
      expect(result.code, result.stderr).toBe(0);
      expect(credentialRequests().map(({ repositoryId }) => repositoryId)).toEqual([ids.one]);
    });

    it('lets --repo name another session repository from inside a checkout', async () => {
      const result = await run(
        cli,
        ['--repo', two, 'issue', 'view', '1'],
        join(workspace(), 'one'),
      );
      expect(result.code, result.stderr).toBe(0);
      expect(credentialRequests().map(({ repositoryId }) => repositoryId)).toEqual([ids.two]);
    });

    it('refuses a repository that is not part of the session, and says so', async () => {
      const result = await run(
        cli,
        ['--repo', 'other/elsewhere', 'issue', 'view', '1'],
        workspace(),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('other/elsewhere is not one of this session');
      expect(result.stderr).toContain(one);
      expect(requests).toEqual([]);
    });

    it('says what the server refused, with its code', async () => {
      const cases = [
        ['not_configured connection_missing', 'No source control connection serves'],
        ['not_configured grant_missing', 'not granted'],
        ['repository_unavailable', 'cannot reach'],
        ['forbidden', '(forbidden)'],
      ] as const;
      for (const [refusal, text] of cases) {
        answer = () => ({ exitCode: 0, stdout: '', stderr: `refused ${refusal}\n` });
        const result = await run(cli, ['issue', 'view', '1'], join(workspace(), 'one'));
        expect(result.code).toBe(1);
        expect(result.stderr, refusal).toContain(text);
        expect(result.stderr, refusal).toContain(`(${refusal.split(' ')[0]}`);
        expect(result.stderr).not.toContain('no usable repository API credential');
      }
    });
  });

  it('uses the only checkout of a session from its folder', async () => {
    await checkout(join(root, 'solo'), 'https://github.com/acme/solo.git', ids.one);
    const result = await run('gh', ['pr', 'list'], join(root, 'solo'));
    expect(result.code, result.stderr).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('says that a session without a repository has no checkout for the CLI', async () => {
    const empty = join(root, 'home');
    await mkdir(empty);
    const result = await run('gh', ['issue', 'view', '1'], empty);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('no repository');
    expect(requests).toEqual([]);
  });
});

describe('writes go through the app, never with a write token', () => {
  let root: string;
  let socket: string;
  let server: ToolServer;
  let requests: ParsedToolRequest[];
  const sessionId = randomUUID();

  async function run(cli: 'gh' | 'glab', args: string[]) {
    let stdout = '';
    let stderr = '';
    const sink = (write: (text: string) => void) =>
      new Writable({
        write(chunk: Buffer, _encoding, done) {
          write(chunk.toString());
          done();
        },
      });
    const code = await runProviderCli(cli, args, {
      binary: join(root, 'no-such-cli'),
      cwd: root,
      env: { [RUNNER_SOCKET_ENV]: socket, [SESSION_ID_ENV]: sessionId },
      stdout: sink((text) => (stdout += text)),
      stderr: sink((text) => (stderr += text)),
    });
    return { code, stdout, stderr };
  }

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'orch-cli-writes-')));
    socket = join(root, 'tools.sock');
    requests = [];
    server = await ToolServer.listen(
      socket,
      (request) => {
        requests.push(request);
        return Promise.resolve({
          exitCode: 0,
          stdout:
            'Pull request #7 is open: Fix it\nfeature → main\nhttps://github.com/acme/one/pull/7\n',
          stderr: '',
        });
      },
      createLogger('silent'),
    );
  });

  afterEach(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const sent = () =>
    requests.map((request) => {
      const { v: _v, sessionId: _session, ...rest } = request;
      return rest;
    });

  it.each([
    ['gh', ['pr', 'create', '--title', 'Fix it', '--body', 'Why', '--draft']],
    ['gh', ['pr', 'create', '-t', 'Fix it', '-b', 'Why', '-d']],
    ['glab', ['mr', 'create', '--title', 'Fix it', '--description', 'Why', '--draft', '--yes']],
    ['glab', ['mr', 'create', '-t', 'Fix it', '-d', 'Why', '--wip', '-y']],
  ] as const)('%s %j opens the pull request through the app', async (cli, args) => {
    const result = await run(cli, [...args]);
    expect(result.code, result.stderr).toBe(0);
    expect(sent()).toEqual([{ tool: 'pull-request', title: 'Fix it', body: 'Why', draft: true }]);
    // The URL on standard output, as the CLI prints it; the app's lines on standard error.
    expect(result.stdout).toBe('https://github.com/acme/one/pull/7\n');
    expect(result.stderr).toContain('Pull request #7 is open');
  });

  it('reads the description from a file', async () => {
    await writeFile(join(root, 'body.md'), 'From a file');
    const result = await run('gh', ['pr', 'create', '-t', 'Fix it', '--body-file', 'body.md']);
    expect(result.code, result.stderr).toBe(0);
    expect(sent()).toEqual([
      { tool: 'pull-request', title: 'Fix it', body: 'From a file', draft: false },
    ]);
  });

  it.each([
    ['gh', ['pr', 'edit', '12', '--title', 'New title'], { number: 12, title: 'New title' }],
    ['gh', ['pr', 'edit', '--body', 'New body'], { body: 'New body' }],
    [
      'gh',
      ['pr', 'edit', 'https://github.com/acme/one/pull/12', '-t', 'T'],
      // The URL goes along: the server checks it is the session's own.
      { number: 12, url: 'https://github.com/acme/one/pull/12', title: 'T' },
    ],
    [
      'glab',
      ['mr', 'update', 'https://gitlab.com/acme/one/-/merge_requests/12', '--ready'],
      { number: 12, url: 'https://gitlab.com/acme/one/-/merge_requests/12', draft: false },
    ],
    // A repository selector goes along too: the server checks it names the session's own.
    [
      'gh',
      ['--repo', 'acme/one', 'pr', 'edit', '7', '-t', 'T'],
      { number: 7, repository: 'acme/one', title: 'T' },
    ],
    [
      'glab',
      ['-R', 'gitlab.com/acme/one', 'mr', 'update', '7', '--ready'],
      { number: 7, repository: 'gitlab.com/acme/one', draft: false },
    ],
    [
      'gh',
      ['--repo=other/elsewhere', 'pr', 'ready', '7'],
      { number: 7, repository: 'other/elsewhere', draft: false },
    ],
    [
      'gh',
      ['pr', 'ready', '-R', 'other/elsewhere'],
      { repository: 'other/elsewhere', draft: false },
    ],
    ['gh', ['pr', 'ready'], { draft: false }],
    ['gh', ['pr', 'ready', '12', '--undo'], { number: 12, draft: true }],
    ['glab', ['mr', 'update', '12', '--ready', '-d', 'D'], { number: 12, body: 'D', draft: false }],
    ['glab', ['mr', 'update', '--draft', '--title', 'T'], { title: 'T', draft: true }],
  ] as const)('%s %j edits the session pull request through the app', async (cli, args, change) => {
    const result = await run(cli, [...args]);
    expect(result.code, result.stderr).toBe(0);
    expect(sent()).toEqual([{ tool: 'pull-request-edit', ...change }]);
  });

  it.each([
    ['gh', ['pr', 'create', '--title', 'T', '--base', 'dev'], '--base'],
    ['gh', ['pr', 'create', '--title', 'T', '--label', 'bug'], '--label'],
    ['gh', ['pr', 'create', '--fill'], '--fill'],
    ['gh', ['--repo', 'acme/one', 'pr', 'create', '--title', 'T'], '--repo'],
    ['gh', ['pr', 'create', '--body', 'no title'], '--title'],
    ['glab', ['mr', 'create', '-t', 'T', '--target-branch', 'dev'], '--target-branch'],
    ['glab', ['mr', 'create', '-t', 'T', '--reviewer', 'ana'], '--reviewer'],
    ['gh', ['pr', 'edit', '--add-label', 'bug'], '--add-label'],
    ['gh', ['pr', 'edit', '--base', 'dev'], '--base'],
    ['glab', ['mr', 'update', '--assignee', 'ana'], '--assignee'],
    ['gh', ['pr', 'edit'], 'nothing to change'],
  ] as const)('%s %j is refused by name', async (cli, args, named) => {
    const result = await run(cli, [...args]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(named);
    expect(requests).toEqual([]);
  });

  it.each([
    ['gh', ['pr', 'merge', '7'], 'orch-merge'],
    ['glab', ['mr', 'merge', '7'], 'orch-merge'],
    ['gh', ['pr', 'close', '7'], 'does not offer'],
    ['gh', ['issue', 'comment', '1', '--body', 'x'], 'does not offer'],
    ['glab', ['issue', 'note', '1', '-m', 'x'], 'does not offer'],
    ['gh', ['api', '-X', 'POST', 'repos/acme/one/issues'], 'only GET'],
    ['gh', ['api', 'repos/acme/one/issues', '-f', 'title=x'], 'only GET'],
    ['glab', ['api', '--method', 'PUT', 'projects/1'], 'only GET'],
  ] as const)('%s %j is refused with the app command that does it', async (cli, args, text) => {
    const result = await run(cli, [...args]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(text);
    expect(requests).toEqual([]);
  });

  it('lets reads and GET API calls ask for the read credential', async () => {
    for (const args of [
      ['api', 'repos/acme/one/issues'],
      ['api', '-X', 'GET', 'search/issues', '-f', 'q=bug'],
      ['pr', 'view', '7'],
      ['issue', 'list', '--label', 'create'],
    ]) {
      requests = [];
      await run('gh', args);
      // Not a checkout: refused before the credential, not by the write rules.
      expect(requests, args.join(' ')).toEqual([]);
    }
    const result = await run('gh', ['pr', 'view', '7']);
    expect(result.stderr).toContain('no repository checkout');
  });
});
