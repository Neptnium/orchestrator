/*
 * In-process fake of the GitHub REST API, for tests.
 *
 * It implements the part of the API the server uses, with GitHub's rules:
 * App JWT verification (RS256, `iss`, `iat`, `exp` at most 10 minutes ahead),
 * installation access tokens that expire and are bound to the repositories
 * and permissions they were created with, ETag / 304, `Link` pagination and
 * rate limits. A token used on another repository or beyond its permissions
 * is refused, as GitHub does.
 *
 * State is scripted with the `add*` methods, which return live objects: a
 * test may change them afterwards (`pull.state = 'closed'`). Faults (an
 * error status, a delay, a dropped connection) are queued with `failNext`.
 *
 * Self-contained on purpose: only `node:` imports and no TypeScript syntax
 * that needs compiling, so it loads under plain Node and a later change can
 * run it as its own process for the end-to-end test (it has no command line
 * or control API yet). It shares no code with the client it tests.
 *
 * The key pair is generated when the first fake starts. No key is ever
 * committed.
 */
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, verify } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

export type FakeLevel = 'read' | 'write';
export type FakePermissions = Record<string, FakeLevel>;

export interface FakeInstallation {
  id: number;
  /** Login of the account the App is installed on. */
  account: string;
  /** Permissions granted to the App on this installation. */
  permissions: FakePermissions;
  repositoryIds: Set<number>;
}

export interface FakeCommit {
  sha: string;
  message: string;
  authorName: string;
  authorLogin: string | null;
  date: string;
}

export interface FakeReview {
  id: number;
  user: string | null;
  state: string;
  body: string;
  commitId: string;
  submittedAt: string | null;
}

export interface FakeReviewComment {
  id: number;
  reviewId: number | null;
  inReplyToId: number | null;
  user: string | null;
  body: string;
  path: string;
  line: number | null;
  side: string;
  commitId: string;
  diffHunk: string;
  createdAt: string;
  updatedAt: string;
}

export interface FakePullRequest {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  user: string | null;
  head: { ref: string; sha: string; owner: string; name: string };
  base: { ref: string; sha: string };
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  /** What GitHub answers once it has computed mergeability. */
  mergeable: boolean;
  mergeableState: string;
  /**
   * False until the pull request was read once: like GitHub, the first read
   * answers `mergeable: null` and starts the computation.
   */
  mergeabilityComputed: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  commits: FakeCommit[];
  reviews: FakeReview[];
  comments: FakeReviewComment[];
}

export interface FakeCheckRun {
  id: number;
  name: string;
  headSha: string;
  status: string;
  conclusion: string | null;
  app: string;
  title: string | null;
  summary: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface FakeStatus {
  sha: string;
  context: string;
  state: string;
  description: string | null;
  targetUrl: string | null;
  updatedAt: string;
}

export interface FakeRepository {
  id: number;
  owner: string;
  name: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  /** Branch name to head commit. */
  branches: Map<string, string>;
  pulls: FakePullRequest[];
  checkRuns: FakeCheckRun[];
  statuses: FakeStatus[];
}

/** An installation access token the fake issued. */
export interface FakeToken {
  token: string;
  installationId: number;
  repositoryIds: number[];
  permissions: FakePermissions;
  /** Milliseconds since the epoch, on the fake's clock. */
  expiresAt: number;
  revoked: boolean;
}

/** One request the fake received. */
export interface FakeRequest {
  method: string;
  /** Path without the base path and the query. */
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  /** Parsed JSON body of a POST. */
  body: unknown;
  /** How the request authenticated: an accepted App JWT, an accepted token, or neither. */
  auth: 'app' | 'installation' | 'none';
  /** The accepted installation token. */
  token: string | null;
  /** Status answered; 0 when the fake dropped or stalled the connection. */
  status: number;
}

/** Makes the next matching requests misbehave. */
export interface FakeFault {
  method?: string;
  /** Matched against the path (without base path and query). */
  path?: RegExp;
  /** How many requests it applies to. Default 1. */
  times?: number;
  /** Answer this status instead of handling the request. */
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  /** Body sent as is, for answers that are not JSON. Wins over `body`. */
  rawBody?: string;
  /** Wait before answering (or before handling, without `status`). */
  delayMs?: number;
  /** Never answer; the connection stays open. */
  hang?: boolean;
  /** Close the connection without answering. */
  reset?: boolean;
  /** Send the status line, headers and half a body, then nothing. */
  stallBody?: boolean;
}

export interface FakeGitHubOptions {
  /** App id the fake accepts as JWT issuer. Default `424242`. */
  appId?: string;
  /** Path prefix of the API, as on GitHub Enterprise Server (`/api/v3`). Default none. */
  basePath?: string;
  /** Lifetime of the tokens it issues. Default one hour, as GitHub. */
  tokenTtlMs?: number;
  /**
   * Origin of the web pages it reports (`html_url`, `clone_url`), for example
   * `https://github.example`. Default: its own HTTP origin.
   */
  webOrigin?: string;
  /** Format of the tokens it issues, see {@link FakeTokenFormat}. Default `legacy`. */
  tokenFormat?: FakeTokenFormat;
}

/**
 * The two formats GitHub has issued installation tokens in. Both start with
 * `ghs_`.
 * - `legacy`: 40 characters, `ghs_` and 36 letters and digits.
 * - `stateless`: `ghs_<app id>_<JWT>`, about 520 characters; what github.com
 *   issues by default since the 2026 rollout.
 */
export type FakeTokenFormat = 'legacy' | 'stateless';

/** Key pair of a fake App. */
export interface FakeAppKeys {
  privateKeyPem: string;
  publicKey: KeyObject;
}

let sharedKeys: FakeAppKeys | null = null;

/** Generates an RSA key pair like the one GitHub gives an App (PKCS#1 PEM). */
export function generateAppKeys(): FakeAppKeys {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(),
    publicKey,
  };
}

const DEFAULT_INSTALLATION_PERMISSIONS: FakePermissions = {
  metadata: 'read',
  contents: 'write',
  pull_requests: 'write',
  checks: 'read',
  statuses: 'read',
};

type Auth =
  | { kind: 'app' }
  | { kind: 'installation'; token: FakeToken }
  | { kind: 'none' }
  | { kind: 'rejected'; message: string };

interface Reply {
  status: number;
  body: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

interface Call {
  request: FakeRequest;
  url: URL;
  auth: Auth;
}

export class FakeGitHub {
  readonly appId: string;
  /** Private key of the App, for the server under test. Generated at run time. */
  readonly privateKeyPem: string;
  readonly installations: FakeInstallation[] = [];
  readonly repositories: FakeRepository[] = [];
  /** Every token issued, oldest first. */
  readonly tokens: FakeToken[] = [];
  /** Every request received, oldest first. */
  readonly requests: FakeRequest[] = [];
  /** Claims of every App JWT accepted, oldest first. */
  readonly appJwts: { iat: number; exp: number; iss: string }[] = [];
  /** Primary rate limit; `resetAt` is in seconds since the epoch. Tests may change it. */
  rateLimit = { limit: 5000, remaining: 5000, resetAt: 0 };
  tokenTtlMs: number;
  /** Format of the next tokens it issues. Tests may change it. */
  tokenFormat: FakeTokenFormat;
  /**
   * Whether the ETag of a list page also covers its `Link` header. False
   * models a host that digests the body only: a page whose items did not
   * change answers 304 even when a next page appeared.
   */
  etagCoversLink = true;
  /** Whether a 304 carries the current `Link` header. */
  linkOn304 = true;

  private readonly publicKey: KeyObject;
  private readonly basePath: string;
  private readonly webOrigin: string | null;
  private readonly server: Server;
  private readonly faults: FakeFault[] = [];
  private offsetMs = 0;
  private nextId = 1000;

  private constructor(options: FakeGitHubOptions, keys: FakeAppKeys) {
    this.appId = options.appId ?? '424242';
    this.basePath = options.basePath ?? '';
    this.webOrigin = options.webOrigin ?? null;
    this.tokenTtlMs = options.tokenTtlMs ?? 60 * 60 * 1000;
    this.tokenFormat = options.tokenFormat ?? 'legacy';
    this.privateKeyPem = keys.privateKeyPem;
    this.publicKey = keys.publicKey;
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        if (!response.headersSent) response.writeHead(500);
        response.end(JSON.stringify({ message: `fake GitHub failed: ${String(error)}` }));
      });
    });
  }

  /** Starts a fake on a free loopback port. `keys` replaces the key pair shared by every fake. */
  static async start(options: FakeGitHubOptions = {}, keys?: FakeAppKeys): Promise<FakeGitHub> {
    sharedKeys ??= generateAppKeys();
    const fake = new FakeGitHub(options, keys ?? sharedKeys);
    // A client that resets its connection must not crash the test process.
    fake.server.on('connection', (socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => {
      fake.server.listen(0, '127.0.0.1', resolve);
    });
    fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 3600;
    return fake;
  }

  /** Origin of the fake, for example `http://127.0.0.1:50123`. */
  get origin(): string {
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  /** Origin of the web pages and clone URLs it reports. */
  get web(): string {
    return this.webOrigin ?? this.origin;
  }

  /** API base URL to configure on the server under test. */
  get url(): string {
    return `${this.origin}${this.basePath}`;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }

  // --- Clock ----------------------------------------------------------------

  /** The fake's clock: real time plus what `advance` added. */
  now(): number {
    return Date.now() + this.offsetMs;
  }

  /** Moves the fake's clock forward (tokens expire, rate limit windows end). */
  advance(ms: number): void {
    this.offsetMs += ms;
  }

  // --- Scripted state ---------------------------------------------------------

  addInstallation(input: { account: string; permissions?: FakePermissions }): FakeInstallation {
    const installation: FakeInstallation = {
      id: this.id(),
      account: input.account,
      permissions: { ...(input.permissions ?? DEFAULT_INSTALLATION_PERMISSIONS) },
      repositoryIds: new Set(),
    };
    this.installations.push(installation);
    return installation;
  }

  /**
   * Adds a repository with its default branch. It joins the installation of
   * its owner, when there is one, unless `installed` is false.
   */
  addRepository(input: {
    owner: string;
    name: string;
    private?: boolean;
    defaultBranch?: string;
    installed?: boolean;
  }): FakeRepository {
    const repository: FakeRepository = {
      id: this.id(),
      owner: input.owner,
      name: input.name,
      private: input.private ?? true,
      archived: false,
      defaultBranch: input.defaultBranch ?? 'main',
      branches: new Map(),
      pulls: [],
      checkRuns: [],
      statuses: [],
    };
    repository.branches.set(repository.defaultBranch, newSha());
    this.repositories.push(repository);
    if (input.installed !== false) {
      this.installations
        .find((installation) => same(installation.account, input.owner))
        ?.repositoryIds.add(repository.id);
    }
    return repository;
  }

  /**
   * Renames a repository, with the heads of the pull requests it holds.
   * Requests must then use the new name, as installation tokens do.
   */
  renameRepository(repository: FakeRepository, name: string): void {
    for (const candidate of this.repositories) {
      for (const pull of candidate.pulls) {
        if (same(pull.head.owner, repository.owner) && same(pull.head.name, repository.name)) {
          pull.head.name = name;
        }
      }
    }
    repository.name = name;
  }

  /** Adds (or moves) a branch; returns its head commit. */
  addBranch(repository: FakeRepository, name: string, sha = newSha()): string {
    repository.branches.set(name, sha);
    return sha;
  }

  /** Adds a pull request whose mergeability is already computed (clean, unless given). */
  addPullRequest(
    repository: FakeRepository,
    input: {
      head: string;
      headRepository?: FakeRepository;
      base?: string;
      title?: string;
    } & Partial<
      Pick<
        FakePullRequest,
        | 'body'
        | 'state'
        | 'merged'
        | 'draft'
        | 'user'
        | 'mergeable'
        | 'mergeableState'
        | 'mergeabilityComputed'
      >
    >,
  ): FakePullRequest {
    const base = input.base ?? repository.defaultBranch;
    const headRepository = input.headRepository ?? repository;
    const now = this.timestamp();
    const closed = input.state === 'closed' || input.merged === true;
    const pull: FakePullRequest = {
      id: this.id(),
      number: repository.pulls.length + 1,
      title: input.title ?? `Changes from ${input.head}`,
      body: input.body ?? null,
      state: closed ? 'closed' : 'open',
      merged: input.merged ?? false,
      draft: input.draft ?? false,
      user: input.user === undefined ? 'octocat' : input.user,
      head: {
        ref: input.head,
        sha: headRepository.branches.get(input.head) ?? this.addBranch(headRepository, input.head),
        owner: headRepository.owner,
        name: headRepository.name,
      },
      base: { ref: base, sha: repository.branches.get(base) ?? this.addBranch(repository, base) },
      createdAt: now,
      updatedAt: now,
      closedAt: closed ? now : null,
      mergedAt: input.merged === true ? now : null,
      mergeable: input.mergeable ?? true,
      mergeableState: input.mergeableState ?? (input.mergeable === false ? 'dirty' : 'clean'),
      mergeabilityComputed: input.mergeabilityComputed ?? true,
      additions: 10,
      deletions: 2,
      changedFiles: 1,
      commits: [],
      reviews: [],
      comments: [],
    };
    repository.pulls.push(pull);
    return pull;
  }

  addCommit(
    pull: FakePullRequest,
    input: { message: string; authorName?: string; authorLogin?: string | null; sha?: string },
  ): FakeCommit {
    const commit: FakeCommit = {
      sha: input.sha ?? newSha(),
      message: input.message,
      authorName: input.authorName ?? 'Mona Lisa',
      authorLogin: input.authorLogin === undefined ? 'octocat' : input.authorLogin,
      date: this.timestamp(),
    };
    pull.commits.push(commit);
    return commit;
  }

  addCheckRun(
    repository: FakeRepository,
    sha: string,
    input: { name: string } & Partial<
      Pick<FakeCheckRun, 'status' | 'conclusion' | 'app' | 'title' | 'summary'>
    >,
  ): FakeCheckRun {
    const status = input.status ?? 'completed';
    const run: FakeCheckRun = {
      id: this.id(),
      name: input.name,
      headSha: sha,
      status,
      conclusion: status === 'completed' ? (input.conclusion ?? 'success') : null,
      app: input.app ?? 'github-actions',
      title: input.title ?? null,
      summary: input.summary ?? null,
      startedAt: status === 'queued' ? null : this.timestamp(),
      completedAt: status === 'completed' ? this.timestamp() : null,
    };
    repository.checkRuns.push(run);
    return run;
  }

  /** Reports a commit status; a later one for the same context replaces the earlier. */
  addStatus(
    repository: FakeRepository,
    sha: string,
    input: { context: string; state: string; description?: string; targetUrl?: string },
  ): FakeStatus {
    const status: FakeStatus = {
      sha,
      context: input.context,
      state: input.state,
      description: input.description ?? null,
      targetUrl: input.targetUrl ?? null,
      updatedAt: this.timestamp(),
    };
    repository.statuses.push(status);
    return status;
  }

  addReview(
    pull: FakePullRequest,
    input: { user: string | null; state: string; body?: string; commitId?: string },
  ): FakeReview {
    const review: FakeReview = {
      id: this.id(),
      user: input.user,
      state: input.state,
      body: input.body ?? '',
      commitId: input.commitId ?? pull.head.sha,
      submittedAt: input.state === 'PENDING' ? null : this.timestamp(),
    };
    pull.reviews.push(review);
    return review;
  }

  addReviewComment(
    pull: FakePullRequest,
    input: { user: string | null; body: string; path: string } & Partial<
      Pick<FakeReviewComment, 'line' | 'side' | 'reviewId' | 'inReplyToId'>
    >,
  ): FakeReviewComment {
    const now = this.timestamp();
    const comment: FakeReviewComment = {
      id: this.id(),
      reviewId: input.reviewId ?? null,
      inReplyToId: input.inReplyToId ?? null,
      user: input.user,
      body: input.body,
      path: input.path,
      line: input.line === undefined ? 1 : input.line,
      side: input.side ?? 'RIGHT',
      commitId: pull.head.sha,
      diffHunk: '@@ -1 +1 @@',
      createdAt: now,
      updatedAt: now,
    };
    pull.comments.push(comment);
    return comment;
  }

  /**
   * Issues an installation token directly, as the access token endpoint would
   * (`metadata: read` is always part of it). For tests of what a token may do.
   */
  issueToken(
    installation: FakeInstallation,
    repositories: FakeRepository[],
    permissions: FakePermissions = installation.permissions,
  ): FakeToken {
    const token: FakeToken = {
      token: this.newToken(),
      installationId: installation.id,
      repositoryIds: repositories.map((repository) => repository.id),
      permissions: { ...permissions, metadata: 'read' },
      expiresAt: this.now() + this.tokenTtlMs,
      revoked: false,
    };
    this.tokens.push(token);
    return token;
  }

  /** A new token value in the current {@link FakeTokenFormat}. Random: it carries no claim. */
  private newToken(): string {
    if (this.tokenFormat === 'legacy') {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
      const characters = Array.from(randomBytes(36), (byte) => alphabet[byte % alphabet.length]);
      return `ghs_${characters.join('')}`;
    }
    const part = (bytes: number): string => randomBytes(bytes).toString('base64url');
    const header = Buffer.from('{"alg":"RS256","typ":"JWT"}').toString('base64url');
    return `ghs_${this.appId}_${header}.${part(96)}.${part(256)}`;
  }

  /** Revokes a token: the next request with it is refused. */
  revokeToken(token: string): void {
    const issued = this.tokens.find((candidate) => candidate.token === token);
    if (issued !== undefined) issued.revoked = true;
  }

  /** Queues a fault for the next matching request(s). */
  failNext(fault: FakeFault): void {
    const times = fault.times ?? 1;
    if (times > 0) this.faults.push({ ...fault, times });
  }

  /** Drops the faults that no request consumed. */
  clearFaults(): void {
    this.faults.length = 0;
  }

  /** Requests received for a method and a path pattern. */
  requestsTo(method: string, path: RegExp): FakeRequest[] {
    return this.requests.filter((request) => request.method === method && path.test(request.path));
  }

  // --- HTTP -----------------------------------------------------------------

  private async handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = incoming.method ?? 'GET';
    const url = new URL(incoming.url ?? '/', this.origin);
    const inside = this.basePath === '' || url.pathname.startsWith(`${this.basePath}/`);
    const request: FakeRequest = {
      method,
      path: inside ? url.pathname.slice(this.basePath.length) : url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: incoming.headers,
      body: undefined,
      auth: 'none',
      token: null,
      status: 0,
    };
    this.requests.push(request);
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    if (text !== '') request.body = parseJson(text);

    const fault = this.takeFault(request);
    if (fault?.delayMs !== undefined) await sleep(fault.delayMs);
    if (fault?.hang === true) return;
    if (fault?.reset === true) {
      incoming.socket.destroy();
      return;
    }
    if (fault?.stallBody === true) {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      response.write('{"partial":');
      return;
    }

    const auth = this.authenticate(incoming.headers.authorization);
    if (auth.kind === 'app') request.auth = 'app';
    if (auth.kind === 'installation') {
      request.auth = 'installation';
      request.token = auth.token.token;
    }

    let reply: Reply;
    if (fault?.status !== undefined) {
      reply = {
        status: fault.status,
        body: fault.body ?? null,
        rawBody: fault.rawBody,
        headers: fault.headers,
      };
    } else if (!inside) {
      reply = notFound();
    } else if (text !== '' && request.body === undefined) {
      reply = { status: 400, body: { message: 'Problems parsing JSON' } };
    } else {
      reply = this.limited(auth) ?? this.route({ request, url, auth });
    }
    this.send(incoming, response, request, auth, reply);
  }

  private takeFault(request: FakeRequest): FakeFault | undefined {
    const index = this.faults.findIndex(
      (fault) =>
        (fault.method === undefined || fault.method === request.method) &&
        (fault.path === undefined || fault.path.test(request.path)),
    );
    const fault = this.faults[index];
    if (fault === undefined) return undefined;
    fault.times = (fault.times ?? 1) - 1;
    if (fault.times <= 0) this.faults.splice(index, 1);
    return fault;
  }

  private send(
    incoming: IncomingMessage,
    response: ServerResponse,
    request: FakeRequest,
    auth: Auth,
    reply: Reply,
  ): void {
    const nowSeconds = Math.floor(this.now() / 1000);
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      // The fake's clock, not the machine's: clients measure waits against it.
      date: new Date(nowSeconds * 1000).toUTCString(),
      'x-github-request-id': randomBytes(8).toString('hex'),
      ...reply.headers,
    };
    const text = reply.rawBody ?? (reply.body === null ? '' : JSON.stringify(reply.body));
    let status = reply.status;
    if (request.method === 'GET' && status === 200) {
      const etag = `W/"${createHash('sha256')
        .update(text)
        .update(this.etagCoversLink ? (headers.link ?? '') : '')
        .digest('hex')
        .slice(0, 32)}"`;
      headers.etag = etag;
      const presented = (incoming.headers['if-none-match'] ?? '').split(',').map((v) => v.trim());
      if (presented.includes(etag)) status = 304;
    }
    if (status === 304 && !this.linkOn304) delete headers.link;
    // Like GitHub: a 304 does not count against the rate limit.
    const counted = auth.kind === 'app' || auth.kind === 'installation';
    if (counted && status !== 304 && this.rateLimit.remaining > 0) this.rateLimit.remaining -= 1;
    headers['x-ratelimit-limit'] = String(this.rateLimit.limit);
    headers['x-ratelimit-remaining'] = String(this.rateLimit.remaining);
    headers['x-ratelimit-reset'] = String(this.rateLimit.resetAt);
    request.status = status;
    response.writeHead(status, headers);
    response.end(status === 304 ? undefined : text);
  }

  // --- Authentication and limits ----------------------------------------------

  private authenticate(header: string | undefined): Auth {
    if (header === undefined) return { kind: 'none' };
    const credential = /^(?:Bearer|token)\s+(\S+)$/i.exec(header)?.[1];
    if (credential === undefined) return { kind: 'rejected', message: 'Bad credentials' };
    // A stateless installation token holds a JWT, but is not an App JWT.
    if (!credential.startsWith('ghs_') && credential.split('.').length === 3) {
      return this.verifyAppJwt(credential);
    }
    const token = this.tokens.find((candidate) => candidate.token === credential);
    if (token === undefined || token.revoked || token.expiresAt <= this.now()) {
      return { kind: 'rejected', message: 'Bad credentials' };
    }
    return { kind: 'installation', token };
  }

  private verifyAppJwt(jwt: string): Auth {
    const undecodable: Auth = {
      kind: 'rejected',
      message: 'A JSON web token could not be decoded',
    };
    const [header, payload, signature] = jwt.split('.');
    if (header === undefined || payload === undefined || signature === undefined) {
      return undecodable;
    }
    const decodedHeader = asRecord(parseJson(Buffer.from(header, 'base64url').toString('utf8')));
    const claims = asRecord(parseJson(Buffer.from(payload, 'base64url').toString('utf8')));
    if (decodedHeader?.alg !== 'RS256' || claims === null) return undecodable;
    const signed = Buffer.from(`${header}.${payload}`);
    if (!verify('RSA-SHA256', signed, this.publicKey, Buffer.from(signature, 'base64url'))) {
      return undecodable;
    }
    const now = Math.floor(this.now() / 1000);
    const { iat, exp, iss } = claims;
    if (typeof iat !== 'number' || iat > now) {
      return {
        kind: 'rejected',
        message:
          "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued",
      };
    }
    if (typeof exp !== 'number' || exp <= now) {
      return {
        kind: 'rejected',
        message:
          "'Expiration time' claim ('exp') must be a numeric value representing the future time at which the assertion expires",
      };
    }
    if (exp > now + 600) {
      return {
        kind: 'rejected',
        message: "'Expiration time' claim ('exp') is too far in the future",
      };
    }
    if ((typeof iss !== 'string' && typeof iss !== 'number') || String(iss) !== this.appId) {
      return { kind: 'rejected', message: 'Integration not found' };
    }
    this.appJwts.push({ iat, exp, iss: String(iss) });
    return { kind: 'app' };
  }

  /** Answers the primary rate limit when the quota is exhausted. */
  private limited(auth: Auth): Reply | null {
    if (auth.kind !== 'app' && auth.kind !== 'installation') return null;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (nowSeconds >= this.rateLimit.resetAt) {
      this.rateLimit.remaining = this.rateLimit.limit;
      this.rateLimit.resetAt = nowSeconds + 3600;
    }
    if (this.rateLimit.remaining > 0) return null;
    return { status: 403, body: { message: 'API rate limit exceeded for installation.' } };
  }

  // --- Routes ---------------------------------------------------------------

  private route(call: Call): Reply {
    const { method, path } = call.request;
    let match: RegExpExecArray | null;

    if ((match = /^\/repos\/([^/]+)\/([^/]+)\/installation$/.exec(path)) && method === 'GET') {
      return this.asApp(call, () =>
        this.getRepositoryInstallation(segment(match, 1), segment(match, 2)),
      );
    }
    if ((match = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)) && method === 'POST') {
      return this.asApp(call, () => this.createAccessToken(Number(segment(match, 1)), call));
    }
    if ((match = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path)) !== null) {
      const rest = match[3] ?? '';
      return this.inRepository(call, segment(match, 1), segment(match, 2), (repository, token) =>
        this.routeRepository(call, repository, token, rest),
      );
    }
    return notFound();
  }

  private routeRepository(
    call: Call,
    repository: FakeRepository,
    token: FakeToken,
    rest: string,
  ): Reply {
    const { method } = call.request;
    const allowed = (permission: string, level: FakeLevel): boolean =>
      covers(token.permissions[permission], level);
    const forbidden: Reply = {
      status: 403,
      body: { message: 'Resource not accessible by integration' },
    };
    let match: RegExpExecArray | null;

    if (rest === '' && method === 'GET') {
      return { status: 200, body: this.repositoryJson(repository) };
    }
    if (rest === '/pulls' && method === 'GET') {
      if (!allowed('pull_requests', 'read')) return forbidden;
      return this.listPulls(call, repository);
    }
    if (rest === '/pulls' && method === 'POST') {
      if (!allowed('pull_requests', 'write')) return forbidden;
      return this.createPull(call, repository);
    }
    if (
      (match = /^\/pulls\/(\d+)(\/commits|\/reviews|\/comments)?$/.exec(rest)) &&
      method === 'GET'
    ) {
      if (!allowed('pull_requests', 'read')) return forbidden;
      const pull = repository.pulls.find((candidate) => candidate.number === Number(match?.[1]));
      if (pull === undefined) return notFound();
      switch (match[2]) {
        case '/commits':
          return this.page(
            call,
            pull.commits.map((commit) => this.commitJson(repository, commit)),
          );
        case '/reviews':
          return this.page(
            call,
            pull.reviews.map((review) => this.reviewJson(repository, pull, review)),
          );
        case '/comments':
          return this.page(
            call,
            pull.comments.map((comment) => this.commentJson(repository, pull, comment)),
          );
        default: {
          const body = this.pullJson(repository, pull, true);
          // GitHub computes mergeability in the background after the first read.
          pull.mergeabilityComputed = true;
          return { status: 200, body };
        }
      }
    }
    if ((match = /^\/git\/ref\/heads\/(.+)$/.exec(rest)) && method === 'GET') {
      if (!allowed('contents', 'read')) return forbidden;
      const branch = decodeURIComponent(segment(match, 1));
      const sha = repository.branches.get(branch);
      // Like GitHub: one reference, or 404 (never the references it prefixes).
      if (sha === undefined) return notFound();
      return {
        status: 200,
        body: { ref: `refs/heads/${branch}`, object: { sha, type: 'commit' } },
      };
    }
    if ((match = /^\/commits\/(.+)\/(check-runs|status)$/.exec(rest)) && method === 'GET') {
      const ref = segment(match, 1);
      const kind = match[2];
      if (!allowed(kind === 'status' ? 'statuses' : 'checks', 'read')) return forbidden;
      const sha = repository.branches.get(ref) ?? (this.knowsCommit(repository, ref) ? ref : null);
      if (sha === null) {
        return { status: 422, body: { message: `No commit found for SHA: ${ref}` } };
      }
      return kind === 'status'
        ? this.combinedStatus(call, repository, sha)
        : this.checkRuns(call, repository, sha);
    }
    return notFound();
  }

  /** Runs an App endpoint: only an App JWT opens it. */
  private asApp(call: Call, run: () => Reply): Reply {
    if (call.auth.kind === 'app') return run();
    const message =
      call.auth.kind === 'rejected' ? call.auth.message : 'A JSON web token could not be decoded';
    return { status: 401, body: { message } };
  }

  /**
   * Runs a repository endpoint: only an installation token whose repositories
   * include this one opens it. Anything else sees 401 or 404, never whether
   * the repository exists.
   */
  private inRepository(
    call: Call,
    owner: string,
    name: string,
    run: (repository: FakeRepository, token: FakeToken) => Reply,
  ): Reply {
    const { auth } = call;
    if (auth.kind === 'rejected') return { status: 401, body: { message: auth.message } };
    if (auth.kind !== 'installation') {
      return { status: 401, body: { message: 'Requires authentication' } };
    }
    const repository = this.findRepository(owner, name);
    if (repository === undefined || !auth.token.repositoryIds.includes(repository.id)) {
      return notFound();
    }
    return run(repository, auth.token);
  }

  private getRepositoryInstallation(owner: string, name: string): Reply {
    const repository = this.findRepository(owner, name);
    const installation =
      repository === undefined
        ? undefined
        : this.installations.find((candidate) => candidate.repositoryIds.has(repository.id));
    if (installation === undefined) return notFound();
    return {
      status: 200,
      body: {
        id: installation.id,
        account: { login: installation.account },
        app_id: Number(this.appId),
        repository_selection: 'selected',
        permissions: installation.permissions,
        suspended_at: null,
      },
    };
  }

  private createAccessToken(installationId: number, call: Call): Reply {
    const installation = this.installations.find((candidate) => candidate.id === installationId);
    if (installation === undefined) return notFound();
    const body = asRecord(call.request.body) ?? {};

    let repositories = this.repositories.filter((repository) =>
      installation.repositoryIds.has(repository.id),
    );
    const names = stringList(body.repositories);
    const ids = Array.isArray(body.repository_ids) ? (body.repository_ids as unknown[]) : null;
    const selected = names !== null || ids !== null;
    if (selected) {
      const wanted = [
        ...(names ?? []).map((name) =>
          repositories.find((candidate) => same(candidate.name, name)),
        ),
        ...(ids ?? []).map((id) => repositories.find((candidate) => candidate.id === id)),
      ];
      if (wanted.length === 0 || wanted.includes(undefined)) {
        return {
          status: 422,
          body: {
            message:
              'There is at least one repository that does not exist or is not accessible to the parent installation.',
          },
        };
      }
      repositories = wanted.filter((repository) => repository !== undefined);
    }

    let permissions: FakePermissions = { ...installation.permissions };
    const requested = asRecord(body.permissions);
    if (requested !== null) {
      permissions = { metadata: 'read' };
      for (const [name, level] of Object.entries(requested)) {
        if (
          (level !== 'read' && level !== 'write') ||
          !covers(installation.permissions[name], level)
        ) {
          return {
            status: 422,
            body: { message: 'The permissions requested are not granted to this installation.' },
          };
        }
        permissions[name] = level;
      }
    }

    const token = this.issueToken(installation, repositories, permissions);
    return {
      status: 201,
      body: {
        token: token.token,
        expires_at: isoSeconds(token.expiresAt),
        permissions: token.permissions,
        repository_selection: selected ? 'selected' : 'all',
        ...(selected
          ? { repositories: repositories.map((repository) => this.repositoryJson(repository)) }
          : {}),
      },
    };
  }

  private listPulls(call: Call, repository: FakeRepository): Reply {
    const { query } = call.request;
    const state = query.state ?? 'open';
    const head = query.head;
    let pulls = repository.pulls.filter((pull) => state === 'all' || pull.state === state);
    // Like GitHub: a `head` without `owner:` is not a filter.
    if (head?.includes(':') === true) {
      const [owner, ...ref] = head.split(':');
      pulls = pulls.filter(
        (pull) => same(pull.head.owner, owner ?? '') && pull.head.ref === ref.join(':'),
      );
    }
    if (query.base !== undefined) pulls = pulls.filter((pull) => pull.base.ref === query.base);
    pulls = [...pulls].sort((a, b) => a.number - b.number);
    if ((query.direction ?? 'desc') === 'desc') pulls.reverse();
    return this.page(
      call,
      pulls.map((pull) => this.pullJson(repository, pull, false)),
    );
  }

  private createPull(call: Call, repository: FakeRepository): Reply {
    const body = asRecord(call.request.body) ?? {};
    const invalid = (errors: unknown[]): Reply => ({
      status: 422,
      body: { message: 'Validation Failed', errors },
    });
    const { title, head, base } = body;
    if (typeof title !== 'string' || title === '') {
      return invalid([{ resource: 'PullRequest', field: 'title', code: 'missing_field' }]);
    }
    if (typeof head !== 'string' || typeof base !== 'string') {
      return invalid([{ resource: 'PullRequest', field: 'head', code: 'missing_field' }]);
    }
    const ref = head.includes(':') ? head.slice(head.indexOf(':') + 1) : head;
    if (!repository.branches.has(ref)) {
      return invalid([{ resource: 'PullRequest', field: 'head', code: 'invalid' }]);
    }
    if (!repository.branches.has(base)) {
      return invalid([{ resource: 'PullRequest', field: 'base', code: 'invalid' }]);
    }
    const existing = repository.pulls.find(
      (pull) =>
        pull.state === 'open' &&
        same(pull.head.owner, repository.owner) &&
        same(pull.head.name, repository.name) &&
        pull.head.ref === ref &&
        pull.base.ref === base,
    );
    if (existing !== undefined) {
      return invalid([
        {
          resource: 'PullRequest',
          code: 'custom',
          message: `A pull request already exists for ${repository.owner}:${ref}.`,
        },
      ]);
    }
    const pull = this.addPullRequest(repository, {
      head: ref,
      base,
      title,
      body: typeof body.body === 'string' ? body.body : null,
      draft: body.draft === true,
      user: 'fake-app[bot]',
      mergeabilityComputed: false,
    });
    return { status: 201, body: this.pullJson(repository, pull, true) };
  }

  private checkRuns(call: Call, repository: FakeRepository, sha: string): Reply {
    let runs = repository.checkRuns.filter((run) => run.headSha === sha);
    if ((call.request.query.filter ?? 'latest') === 'latest') {
      const latest = new Map<string, FakeCheckRun>();
      for (const run of runs) latest.set(`${run.app}/${run.name}`, run);
      runs = [...latest.values()];
    }
    const all = runs.map((run) => ({
      id: run.id,
      name: run.name,
      head_sha: run.headSha,
      status: run.status,
      conclusion: run.conclusion,
      html_url: `${this.web}/${repository.owner}/${repository.name}/runs/${run.id}`,
      started_at: run.startedAt,
      completed_at: run.completedAt,
      app: { slug: run.app },
      output: { title: run.title, summary: run.summary },
    }));
    const paged = this.page(call, all);
    return { ...paged, body: { total_count: all.length, check_runs: paged.body } };
  }

  private combinedStatus(call: Call, repository: FakeRepository, sha: string): Reply {
    const latest = new Map<string, FakeStatus>();
    for (const status of repository.statuses) {
      if (status.sha === sha) latest.set(status.context, status);
    }
    const statuses = [...latest.values()];
    const state = statuses.some((status) => status.state === 'failure' || status.state === 'error')
      ? 'failure'
      : statuses.length === 0 || statuses.some((status) => status.state === 'pending')
        ? 'pending'
        : 'success';
    const paged = this.page(
      call,
      statuses.map((status) => ({
        context: status.context,
        state: status.state,
        description: status.description,
        target_url: status.targetUrl,
        created_at: status.updatedAt,
        updated_at: status.updatedAt,
      })),
    );
    return {
      ...paged,
      body: { state, sha, total_count: statuses.length, statuses: paged.body },
    };
  }

  /** One page of a list, with the `Link` header GitHub sends. */
  private page(call: Call, items: unknown[]): Reply {
    const { query } = call.request;
    const perPage = Math.min(Math.max(Number(query.per_page ?? 30) || 30, 1), 100);
    const page = Math.max(Number(query.page ?? 1) || 1, 1);
    const last = Math.max(Math.ceil(items.length / perPage), 1);
    const link = (number: number, rel: string): string => {
      const target = new URL(call.url);
      target.searchParams.set('page', String(number));
      return `<${target.href}>; rel="${rel}"`;
    };
    const links: string[] = [];
    if (page > 1) links.push(link(page - 1, 'prev'), link(1, 'first'));
    if (page < last) links.push(link(page + 1, 'next'), link(last, 'last'));
    return {
      status: 200,
      body: items.slice((page - 1) * perPage, page * perPage),
      headers: links.length === 0 ? undefined : { link: links.join(', ') },
    };
  }

  // --- JSON shapes ------------------------------------------------------------

  private repositoryJson(repository: FakeRepository): Record<string, unknown> {
    const fullName = `${repository.owner}/${repository.name}`;
    return {
      id: repository.id,
      name: repository.name,
      full_name: fullName,
      owner: { login: repository.owner },
      private: repository.private,
      archived: repository.archived,
      default_branch: repository.defaultBranch,
      clone_url: `${this.web}/${fullName}.git`,
      html_url: `${this.web}/${fullName}`,
    };
  }

  private pullJson(
    repository: FakeRepository,
    pull: FakePullRequest,
    details: boolean,
  ): Record<string, unknown> {
    const repo = this.repositoryJson(repository);
    const headRepository = this.findRepository(pull.head.owner, pull.head.name);
    const computed = pull.mergeabilityComputed && !pull.merged;
    return {
      id: pull.id,
      number: pull.number,
      html_url: `${this.web}/${repository.owner}/${repository.name}/pull/${pull.number}`,
      state: pull.state,
      title: pull.title,
      body: pull.body,
      draft: pull.draft,
      user: pull.user === null ? null : { login: pull.user },
      head: {
        ref: pull.head.ref,
        sha: pull.head.sha,
        repo: headRepository === undefined ? null : this.repositoryJson(headRepository),
      },
      base: { ref: pull.base.ref, sha: pull.base.sha, repo },
      created_at: pull.createdAt,
      updated_at: pull.updatedAt,
      closed_at: pull.closedAt,
      merged_at: pull.mergedAt,
      ...(details
        ? {
            merged: pull.merged,
            mergeable: computed ? pull.mergeable : null,
            mergeable_state: computed ? pull.mergeableState : 'unknown',
            commits: pull.commits.length,
            additions: pull.additions,
            deletions: pull.deletions,
            changed_files: pull.changedFiles,
          }
        : {}),
    };
  }

  private commitJson(repository: FakeRepository, commit: FakeCommit): Record<string, unknown> {
    return {
      sha: commit.sha,
      html_url: `${this.web}/${repository.owner}/${repository.name}/commit/${commit.sha}`,
      commit: {
        message: commit.message,
        author: { name: commit.authorName, date: commit.date },
      },
      author: commit.authorLogin === null ? null : { login: commit.authorLogin },
    };
  }

  private reviewJson(
    repository: FakeRepository,
    pull: FakePullRequest,
    review: FakeReview,
  ): Record<string, unknown> {
    return {
      id: review.id,
      user: review.user === null ? null : { login: review.user },
      body: review.body,
      state: review.state,
      commit_id: review.commitId,
      submitted_at: review.submittedAt,
      html_url: `${this.web}/${repository.owner}/${repository.name}/pull/${pull.number}#pullrequestreview-${review.id}`,
    };
  }

  private commentJson(
    repository: FakeRepository,
    pull: FakePullRequest,
    comment: FakeReviewComment,
  ): Record<string, unknown> {
    return {
      id: comment.id,
      pull_request_review_id: comment.reviewId,
      ...(comment.inReplyToId === null ? {} : { in_reply_to_id: comment.inReplyToId }),
      user: comment.user === null ? null : { login: comment.user },
      body: comment.body,
      path: comment.path,
      line: comment.line,
      side: comment.side,
      commit_id: comment.commitId,
      diff_hunk: comment.diffHunk,
      created_at: comment.createdAt,
      updated_at: comment.updatedAt,
      html_url: `${this.web}/${repository.owner}/${repository.name}/pull/${pull.number}#discussion_r${comment.id}`,
    };
  }

  // --- Helpers ----------------------------------------------------------------

  private findRepository(owner: string, name: string): FakeRepository | undefined {
    return this.repositories.find(
      (repository) => same(repository.owner, owner) && same(repository.name, name),
    );
  }

  private knowsCommit(repository: FakeRepository, sha: string): boolean {
    return (
      [...repository.branches.values()].includes(sha) ||
      repository.pulls.some(
        (pull) =>
          pull.head.sha === sha ||
          pull.base.sha === sha ||
          pull.commits.some((commit) => commit.sha === sha),
      ) ||
      repository.checkRuns.some((run) => run.headSha === sha) ||
      repository.statuses.some((status) => status.sha === sha)
    );
  }

  private id(): number {
    this.nextId += 1;
    return this.nextId;
  }

  private timestamp(): string {
    return isoSeconds(this.now());
  }
}

function notFound(): Reply {
  return { status: 404, body: { message: 'Not Found' } };
}

/** A captured path segment, decoded. */
function segment(match: RegExpExecArray | null, index: number): string {
  return decodeURIComponent(match?.[index] ?? '');
}

function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Whether a granted level satisfies a wanted one (`write` includes `read`). */
function covers(granted: FakeLevel | undefined, wanted: FakeLevel): boolean {
  return granted === 'write' || (granted === 'read' && wanted === 'read');
}

function newSha(): string {
  return randomBytes(20).toString('hex');
}

/** GitHub's timestamp format: ISO 8601 in UTC, whole seconds. */
function isoSeconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Parses JSON; undefined when the text is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;
}
