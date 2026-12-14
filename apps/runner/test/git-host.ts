/**
 * A private git host for tests: HTTPS on `git.test` (a throwaway self-signed
 * certificate made by openssl at start), smart HTTP through
 * `git http-backend`, and Basic authentication with tokens it issues, each
 * valid for one repository, with read or write access, until it expires or
 * is revoked. Every request is recorded with the token it carried (or
 * none), so tests can tell exactly when git used a credential.
 *
 * Git finds it through a global configuration file (`http.sslCAInfo`,
 * `http.curloptResolve`) that tests select with `GIT_CONFIG_GLOBAL`; the
 * system configuration is ignored (`GIT_CONFIG_NOSYSTEM`), so no helper of
 * the machine (a keychain) ever sees a test token. No real network.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const GIT_HOST = 'git.test';

// Environment of the test's own git commands (seeding repositories).
const SEED_ENV = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Seed',
  GIT_AUTHOR_EMAIL: 'seed@example.invalid',
  GIT_COMMITTER_NAME: 'Seed',
  GIT_COMMITTER_EMAIL: 'seed@example.invalid',
};

export interface Grant {
  repo: string;
  access: 'read' | 'write';
  expiresAt: number;
  revoked: boolean;
}

export interface Attempt {
  repo: string;
  service: string;
  token: string | null;
  outcome: 'ok' | 'unauthorized' | 'forbidden';
}

export class GitHost {
  readonly attempts: Attempt[] = [];
  private readonly grants = new Map<string, Grant>();
  private readonly publicRepos = new Set<string>();
  // While true, pack transfers (upload-pack POSTs) are accepted and never
  // answered: a clone stops after creating its repository.
  stallPacks = false;
  redirectWithoutDotGit = false;
  private readonly stalled = new Set<ServerResponse>();
  private server!: Server;
  port = 0;

  private constructor(readonly dir: string) {}

  static async start(): Promise<GitHost> {
    const host = new GitHost(await mkdtemp(join(tmpdir(), 'orch-git-host-')));
    const key = join(host.dir, 'key.pem');
    const cert = join(host.dir, 'cert.pem');
    await exec('openssl', [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-days',
      '2',
      '-subj',
      `/CN=${GIT_HOST}`,
      '-addext',
      `subjectAltName=DNS:${GIT_HOST}`,
      '-keyout',
      key,
      '-out',
      cert,
    ]);
    await mkdir(join(host.dir, 'repos'), { recursive: true });
    host.server = createServer(
      { key: await readFile(key), cert: await readFile(cert) },
      (req, res) => {
        void host.handle(req, res);
      },
    );
    await new Promise<void>((resolve) => host.server.listen(0, '127.0.0.1', resolve));
    host.port = (host.server.address() as AddressInfo).port;
    await writeFile(
      host.gitConfigPath,
      `[http]\n\tsslCAInfo = ${cert}\n\tcurloptResolve = ${GIT_HOST}:${String(host.port)}:127.0.0.1\n`,
    );
    return host;
  }

  get gitConfigPath(): string {
    return join(this.dir, 'gitconfig');
  }

  // Variables that make any git process of the test find this host.
  get env(): Record<string, string> {
    return { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: this.gitConfigPath };
  }

  url(repo: string): string {
    return `https://${GIT_HOST}:${String(this.port)}/${repo}.git`;
  }

  barePath(repo: string): string {
    return join(this.dir, 'repos', `${repo}.git`);
  }

  // Creates a bare repository with one commit on `main` (and the other
  // branches given, each one commit ahead of main); returns main's head.
  async createRepo(
    repo: string,
    options: { branches?: string[]; public?: boolean } = {},
  ): Promise<string> {
    const bare = this.barePath(repo);
    await mkdir(bare, { recursive: true });
    await this.git(bare, 'init', '--quiet', '--bare', '--initial-branch=main');
    const work = await mkdtemp(join(this.dir, 'seed-'));
    await this.git(work, 'init', '--quiet', '--initial-branch=main');
    await writeFile(join(work, 'README.md'), `# ${repo}\n`);
    await this.git(work, 'add', 'README.md');
    await this.git(work, 'commit', '--quiet', '-m', 'Initial commit');
    await this.git(work, 'push', '--quiet', bare, 'main');
    for (const branch of options.branches ?? []) {
      await this.git(work, 'checkout', '--quiet', '-b', branch, 'main');
      await writeFile(join(work, 'branch.txt'), `${branch}\n`);
      await this.git(work, 'add', 'branch.txt');
      await this.git(work, 'commit', '--quiet', '-m', `Work on ${branch}`);
      await this.git(work, 'push', '--quiet', bare, branch);
    }
    await rm(work, { recursive: true, force: true });
    if (options.public === true) this.publicRepos.add(repo);
    return this.head(repo, 'main');
  }

  // Adds commits on top of a branch (one file each), as someone else
  // pushing them; returns the branch's new head.
  async commitOn(repo: string, branch: string, count = 1): Promise<string> {
    const work = await mkdtemp(join(this.dir, 'seed-'));
    try {
      await this.git(work, 'clone', '--quiet', '--branch', branch, this.barePath(repo), '.');
      for (let index = 0; index < count; index++) {
        const name = `${branch.replaceAll('/', '-')}-${randomBytes(4).toString('hex')}.txt`;
        await writeFile(join(work, name), `${name}\n`);
        await this.git(work, 'add', name);
        await this.git(work, 'commit', '--quiet', '-m', `Add ${name}`);
      }
      await this.git(work, 'push', '--quiet', 'origin', branch);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    return this.head(repo, branch);
  }

  // Commits a symbolic link on a branch; returns the branch's new head.
  async commitSymlink(repo: string, branch: string, name: string, target: string): Promise<string> {
    const work = await mkdtemp(join(this.dir, 'seed-'));
    try {
      await this.git(work, 'clone', '--quiet', '--branch', branch, this.barePath(repo), '.');
      await rm(join(work, name), { force: true });
      await symlink(target, join(work, name));
      await this.git(work, 'add', name);
      await this.git(work, 'commit', '--quiet', '-m', `Link ${name}`);
      await this.git(work, 'push', '--quiet', 'origin', branch);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    return this.head(repo, branch);
  }

  // Adds a branch one commit ahead of main, as someone else pushing it.
  async addBranch(repo: string, branch: string): Promise<string> {
    const work = await mkdtemp(join(this.dir, 'seed-'));
    try {
      await this.git(work, 'clone', '--quiet', this.barePath(repo), '.');
      await this.git(work, 'checkout', '--quiet', '-b', branch);
      await writeFile(join(work, 'branch.txt'), `${branch}\n`);
      await this.git(work, 'add', 'branch.txt');
      await this.git(work, 'commit', '--quiet', '-m', `Work on ${branch}`);
      await this.git(work, 'push', '--quiet', 'origin', branch);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
    return this.head(repo, branch);
  }

  async head(repo: string, branch: string): Promise<string> {
    const { stdout } = await this.git(this.barePath(repo), 'rev-parse', `refs/heads/${branch}`);
    return stdout.trim();
  }

  async hasBranch(repo: string, branch: string): Promise<boolean> {
    try {
      await this.git(this.barePath(repo), 'rev-parse', '--verify', `refs/heads/${branch}`);
      return true;
    } catch {
      return false;
    }
  }

  git(cwd: string, ...args: string[]): Promise<{ stdout: string; stderr: string }> {
    return exec('git', args, { cwd, env: SEED_ENV });
  }

  // Issues a token for one repository, like a git host's installation token.
  issue(
    repo: string,
    access: 'read' | 'write',
    ttlMs = 60 * 60 * 1000,
  ): { username: string; token: string; expiresAt: string } {
    const token = `test-token-${randomBytes(18).toString('hex')}`;
    const expiresAt = Date.now() + ttlMs;
    this.grants.set(token, { repo, access, expiresAt, revoked: false });
    return { username: 'x-access-token', token, expiresAt: new Date(expiresAt).toISOString() };
  }

  revoke(token: string): void {
    const grant = this.grants.get(token);
    if (grant) grant.revoked = true;
  }

  // Tokens git presented, in order (requests without one are left out).
  tokensUsed(): string[] {
    return this.attempts.flatMap((attempt) => (attempt.token === null ? [] : [attempt.token]));
  }

  // Pack transfers held by stallPacks, still unanswered.
  get stalledCount(): number {
    return this.stalled.size;
  }

  // Drops the held pack transfers (their clients see the connection close).
  releaseStalled(): void {
    for (const res of this.stalled) res.destroy();
    this.stalled.clear();
  }

  async close(): Promise<void> {
    this.releaseStalled();
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
      this.server.closeAllConnections();
    });
    await rm(this.dir, { recursive: true, force: true });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `https://${GIT_HOST}`);
    if (
      this.redirectWithoutDotGit &&
      url.pathname.endsWith('/info/refs') &&
      !url.pathname.endsWith('.git/info/refs')
    ) {
      const location = `${url.pathname.replace(/\/info\/refs$/, '.git/info/refs')}${url.search}`;
      res.writeHead(301, { location }).end();
      return;
    }
    const match = /^\/(.+?)\.git(\/.*)$/.exec(decodeURIComponent(url.pathname));
    if (!match) {
      res.writeHead(404).end();
      return;
    }
    const repo = match[1]!;
    const service =
      url.searchParams.get('service') ?? (match[2]!.startsWith('/git-') ? match[2]!.slice(1) : '');
    const write = service === 'git-receive-pack';
    const token = basicPassword(req.headers.authorization);
    const grant = token === null ? undefined : this.grants.get(token);
    const valid =
      grant !== undefined && !grant.revoked && grant.repo === repo && grant.expiresAt > Date.now();
    let outcome: Attempt['outcome'] = 'ok';
    if (!valid && !(this.publicRepos.has(repo) && !write)) outcome = 'unauthorized';
    else if (write && grant?.access !== 'write') outcome = 'forbidden';
    this.attempts.push({ repo, service, token, outcome });
    if (outcome === 'unauthorized') {
      res.writeHead(401, { 'www-authenticate': 'Basic realm="git.test"' }).end();
      return;
    }
    if (outcome === 'forbidden') {
      res.writeHead(403).end();
      return;
    }
    if (this.stallPacks && req.method === 'POST' && service === 'git-upload-pack') {
      this.stalled.add(res);
      return;
    }
    await this.backend(req, res, `/${repo}.git${match[2]!}`, url.search.slice(1), valid);
  }

  // Runs `git http-backend` as a CGI program.
  private backend(
    req: IncomingMessage,
    res: ServerResponse,
    pathInfo: string,
    query: string,
    authenticated: boolean,
  ): Promise<void> {
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_PROJECT_ROOT: join(this.dir, 'repos'),
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: pathInfo,
      QUERY_STRING: query,
      REQUEST_METHOD: req.method ?? 'GET',
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      REMOTE_ADDR: '127.0.0.1',
    };
    // A REMOTE_USER enables receive-pack.
    if (authenticated) env.REMOTE_USER = 'x-access-token';
    if (req.headers['content-length']) env.CONTENT_LENGTH = req.headers['content-length'];
    if (typeof req.headers['git-protocol'] === 'string')
      env.GIT_PROTOCOL = req.headers['git-protocol'];
    if (typeof req.headers['content-encoding'] === 'string') {
      env.HTTP_CONTENT_ENCODING = req.headers['content-encoding'];
    }
    return new Promise((resolve) => {
      const child = spawn('git', ['http-backend'], { env });
      req.pipe(child.stdin);
      child.stdin.on('error', () => undefined);
      let head = Buffer.alloc(0);
      let started = false;
      child.stdout.on('data', (chunk: Buffer) => {
        if (started) {
          res.write(chunk);
          return;
        }
        head = Buffer.concat([head, chunk]);
        const end = head.indexOf('\r\n\r\n');
        if (end === -1) return;
        started = true;
        let status = 200;
        const headers: Record<string, string> = {};
        for (const line of head.subarray(0, end).toString('latin1').split('\r\n')) {
          const colon = line.indexOf(':');
          if (colon === -1) continue;
          const name = line.slice(0, colon).trim();
          const value = line.slice(colon + 1).trim();
          if (name.toLowerCase() === 'status') status = Number.parseInt(value, 10);
          else headers[name] = value;
        }
        res.writeHead(status, headers);
        res.write(head.subarray(end + 4));
      });
      child.on('close', () => {
        if (!started) res.writeHead(500);
        res.end();
        resolve();
      });
    });
  }
}

function basicPassword(header: string | undefined): string | null {
  if (header === undefined || !header.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon === -1 ? null : decoded.slice(colon + 1);
}
