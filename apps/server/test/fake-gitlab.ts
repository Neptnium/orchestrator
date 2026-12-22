/*
 * In-process fake of GitLab (gitlab.com or a self-managed instance), for
 * tests: the OAuth provider and the part of the REST API (`/api/v4`) the
 * server uses, with GitLab's rules as its documentation states them.
 *
 * - OAuth: `/oauth/authorize` is the browser's, so a test calls
 *   {@link FakeGitLab.authorize} with the URL the server built, which checks
 *   it like GitLab and answers the callback URL. `/oauth/token` checks the
 *   application, the redirect URI and PKCE (`S256`); a code works once; a
 *   refresh revokes the previous access and refresh tokens and answers a new
 *   pair; a refresh token used twice is refused. `/oauth/revoke`.
 * - Users, the instance's version, projects (with Private, Internal and
 *   Public visibility and member roles), branches, merge requests, pipelines
 *   with their jobs and trigger jobs, commit statuses (filtered by
 *   `pipeline_id` from 17.9 only, as GitLab), reviewers, approvals and
 *   discussions.
 * - Deploy tokens and project access tokens (date-only expiry at 00:00 UTC,
 *   rotation that revokes the previous token, family revocation when a
 *   revoked token is rotated, a bot user per project access token), and the
 *   admin user endpoints (`is_admin`, `external`, Admin Mode).
 * - Faults (`failNext`), rate limits (429 with `Retry-After` and
 *   `RateLimit-Reset`) and switches for the behaviours nobody verified on a
 *   real GitLab (`projectAccessTokensAcceptOAuth`, `externalSticksOnBots`).
 *
 * Self-contained on purpose, like `fake-github.ts`: only `node:` imports and
 * no TypeScript syntax that needs compiling. It shares no code with the
 * client it tests. Every token value is random and generated at run time.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

/** GitLab's access levels. */
export const ACCESS = {
  guest: 10,
  reporter: 20,
  developer: 30,
  maintainer: 40,
  owner: 50,
} as const;

export interface FakeGitLabUser {
  id: number;
  username: string;
  name: string;
  isAdmin: boolean;
  external: boolean;
  bot: boolean;
  state: 'active' | 'blocked';
}

export interface FakeApplication {
  /** Application id (`client_id`). */
  uid: string;
  secret: string;
  redirectUri: string;
  scopes: string[];
  confidential: boolean;
}

export interface FakeOAuthToken {
  accessToken: string;
  refreshToken: string;
  applicationUid: string;
  userId: number;
  scopes: string[];
  /** Seconds since the epoch, on the fake's clock. */
  createdAt: number;
  expiresIn: number;
  revoked: boolean;
  /** True once its refresh token was exchanged. */
  refreshed: boolean;
}

export interface FakeAuthorizationCode {
  code: string;
  applicationUid: string;
  userId: number;
  redirectUri: string;
  scopes: string[];
  challenge: string | null;
  method: string | null;
  expiresAt: number;
  used: boolean;
}

export interface FakeCommit {
  sha: string;
  message: string;
  authorName: string;
  date: string;
}

export interface FakeJob {
  id: number;
  name: string;
  stage: string;
  status: string;
  allowFailure: boolean;
  retried: boolean;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface FakePipeline {
  id: number;
  projectId: number;
  sha: string;
  status: string;
  jobs: FakeJob[];
  bridges: FakeJob[];
}

export interface FakeCommitStatus {
  id: number;
  sha: string;
  name: string;
  status: string;
  allowFailure: boolean;
  pipelineId: number | null;
  description: string | null;
  targetUrl: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface FakeNote {
  id: number;
  type: 'DiffNote' | 'DiscussionNote' | null;
  body: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  system: boolean;
  resolvable: boolean;
  resolved: boolean;
  position: {
    newPath: string;
    oldPath: string;
    newLine: number | null;
    oldLine: number | null;
    headSha: string;
  } | null;
}

export interface FakeDiscussion {
  id: string;
  individualNote: boolean;
  notes: FakeNote[];
}

export interface FakeMergeRequest {
  id: number;
  iid: number;
  projectId: number;
  sourceProjectId: number;
  title: string;
  description: string | null;
  state: 'opened' | 'closed' | 'merged' | 'locked';
  draft: boolean;
  author: string | null;
  sourceBranch: string;
  targetBranch: string;
  sha: string;
  startSha: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  mergedAt: string | null;
  detailedMergeStatus: string;
  hasConflicts: boolean;
  /** GitLab's text: a number, or `1000+`. */
  changesCount: string | null;
  headPipelineId: number | null;
  commits: FakeCommit[];
  reviewers: { username: string; state: string }[];
  approvals: { username: string; approvedAt: string | null }[];
  discussions: FakeDiscussion[];
}

export interface FakeDeployToken {
  id: number;
  projectId: number;
  name: string;
  username: string;
  token: string;
  scopes: string[];
  /** `YYYY-MM-DD`, or null for no expiry. */
  expiresAt: string | null;
  revoked: boolean;
}

export interface FakeProjectAccessToken {
  id: number;
  projectId: number;
  name: string;
  token: string;
  scopes: string[];
  accessLevel: number;
  /** `YYYY-MM-DD`. */
  expiresAt: string;
  userId: number;
  revoked: boolean;
  /** Id of the first token of its rotation family. */
  familyId: number;
}

/**
 * What GitLab answers a project's project access token creation:
 * `allowed`, or a refusal (a gitlab.com Free namespace, a trial namespace
 * that already holds its one token).
 */
export type FakeAccessTokenPolicy = 'allowed' | { status: number; message: string };

export interface FakeProject {
  id: number;
  /** Owning namespace's avatar URL to include in responses. */
  ownerAvatarUrl?: string;
  /** `group/subgroup/name`. */
  path: string;
  visibility: 'private' | 'internal' | 'public';
  archived: boolean;
  defaultBranch: string;
  /** User id to access level. */
  members: Map<number, number>;
  branches: Map<string, string>;
  mergeRequests: FakeMergeRequest[];
  pipelines: FakePipeline[];
  statuses: FakeCommitStatus[];
  deployTokens: FakeDeployToken[];
  accessTokens: FakeProjectAccessToken[];
  accessTokenPolicy: FakeAccessTokenPolicy;
  /** `merge` (default), `rebase_merge` or `ff`. */
  mergeMethod?: string;
  /** `never`, `always`, `default_on` or `default_off` (default). */
  squashOption?: string;
  /** Issues, read without a credential on a public project. */
  issues?: FakeGitLabIssue[];
}

/** An issue of a fake project. */
export interface FakeGitLabIssue {
  id: number;
  iid: number;
  title: string;
  description: string;
  state: 'opened' | 'closed';
  labels: string[];
}

/** One request the fake received. */
export interface FakeRequest {
  method: string;
  /** Path without the query, `%2F` kept encoded. */
  path: string;
  query: Record<string, string>;
  headers: IncomingHttpHeaders;
  /** Parsed body (JSON or form). */
  body: Record<string, unknown> | undefined;
  /** User the request authenticated as, or null. */
  userId: number | null;
  /** Status answered; 0 when the fake dropped or stalled the connection. */
  status: number;
}

/** Makes the next matching requests misbehave. */
export interface FakeFault {
  method?: string;
  /** Matched against the path (without the query). */
  path?: RegExp;
  /** How many requests it applies to. Default 1. */
  times?: number;
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  /** Wait before handling the request. */
  delayMs?: number;
  /** Handle the request at once, then wait before answering (GitLab applied it, the answer is late). */
  delayResponseMs?: number;
  hang?: boolean;
  reset?: boolean;
}

export interface FakeGitLabOptions {
  /** GitLab's version (`GET /version`). Default `17.9.2-ee`. */
  version?: string;
  /** Whether the admin API needs a token with `admin_mode`. Default true. */
  adminMode?: boolean;
  /** Lifetime of OAuth access tokens, in seconds. Default 7,200, as GitLab. */
  accessTokenTtlSeconds?: number;
}

interface Reply {
  status: number;
  body: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

type Auth =
  | { kind: 'none' }
  | { kind: 'rejected'; expired: boolean }
  | { kind: 'oauth'; token: FakeOAuthToken; user: FakeGitLabUser }
  | { kind: 'project_token'; token: FakeProjectAccessToken; user: FakeGitLabUser };

interface Call {
  request: FakeRequest;
  url: URL;
  auth: Auth;
  /** Path segments below `/api/v4`, decoded. */
  segments: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PAGE_LIMIT = 100;

export class FakeGitLab {
  readonly users: FakeGitLabUser[] = [];
  readonly applications: FakeApplication[] = [];
  readonly oauthTokens: FakeOAuthToken[] = [];
  readonly codes: FakeAuthorizationCode[] = [];
  readonly projects: FakeProject[] = [];
  /** Every request received, oldest first. */
  readonly requests: FakeRequest[] = [];
  private readonly projectAliases = new Map<string, FakeProject>();
  /** Revocations received on `/oauth/revoke`, oldest first. */
  readonly revocations: { token: string; clientId: string | null }[] = [];
  /** Rate limit of the API; `resetAt` is in seconds since the epoch. Tests may change it. */
  rateLimit = { limit: 2000, remaining: 2000, resetAt: 0 };
  version: string;
  adminMode: boolean;
  accessTokenTtlSeconds: number;
  /**
   * Whether the project access token endpoints accept an OAuth access token.
   * GitLab's documentation describes them with personal access tokens; false
   * models a GitLab that refuses OAuth there (403).
   */
  projectAccessTokensAcceptOAuth = true;
  /** Whether `external: true` sticks on a project bot user. False models a GitLab that ignores it. */
  externalSticksOnBots = true;
  /**
   * Origin of the pages it reports, for example `https://127.0.0.1:50123`:
   * a real GitLab's pages are https, which the stored copy of a merge
   * request requires. Default: its own (plain http) origin.
   */
  webOrigin: string | null = null;

  private readonly server: Server;
  private readonly faults: FakeFault[] = [];
  private offsetMs = 0;
  private nextId = 1000;

  private constructor(options: FakeGitLabOptions) {
    this.version = options.version ?? '17.9.2-ee';
    this.adminMode = options.adminMode ?? true;
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds ?? 7200;
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        if (!response.headersSent) response.writeHead(500);
        response.end(JSON.stringify({ message: `fake GitLab failed: ${String(error)}` }));
      });
    });
  }

  /** Starts a fake on a free loopback port. */
  static async start(options: FakeGitLabOptions = {}): Promise<FakeGitLab> {
    const fake = new FakeGitLab(options);
    fake.server.on('connection', (socket) => socket.on('error', () => undefined));
    await new Promise<void>((resolve) => {
      fake.server.listen(0, '127.0.0.1', resolve);
    });
    fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 60;
    return fake;
  }

  /** Origin of the fake, its base URL: for example `http://127.0.0.1:50123`. */
  get url(): string {
    const address = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${address.port}`;
  }

  /** Host of its repository URLs. */
  get host(): string {
    return new URL(this.url).host;
  }

  /** Origin of the pages it reports (`web_url`, `http_url_to_repo`): {@link FakeGitLab.webOrigin}, or its own. */
  get web(): string {
    return this.webOrigin ?? this.url;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
    });
  }

  // --- Clock ------------------------------------------------------------------

  now(): number {
    return Date.now() + this.offsetMs;
  }

  advance(ms: number): void {
    this.offsetMs += ms;
  }

  // --- Scripted state -----------------------------------------------------------

  addUser(input: {
    username: string;
    name?: string;
    isAdmin?: boolean;
    external?: boolean;
  }): FakeGitLabUser {
    const user: FakeGitLabUser = {
      id: this.id(),
      username: input.username,
      name: input.name ?? input.username,
      isAdmin: input.isAdmin ?? false,
      external: input.external ?? false,
      bot: false,
      state: 'active',
    };
    this.users.push(user);
    return user;
  }

  addApplication(input: {
    redirectUri: string;
    scopes?: string[];
    confidential?: boolean;
  }): FakeApplication {
    const application: FakeApplication = {
      uid: randomBytes(32).toString('hex'),
      secret: `gloas-${randomBytes(32).toString('hex')}`,
      redirectUri: input.redirectUri,
      scopes: input.scopes ?? ['api'],
      confidential: input.confidential ?? true,
    };
    this.applications.push(application);
    return application;
  }

  addProject(input: {
    path: string;
    ownerAvatarUrl?: string;
    visibility?: FakeProject['visibility'];
    defaultBranch?: string;
    members?: [FakeGitLabUser, number][];
  }): FakeProject {
    const defaultBranch = input.defaultBranch ?? 'main';
    const project: FakeProject = {
      id: this.id(),
      path: input.path,
      ...(input.ownerAvatarUrl === undefined ? {} : { ownerAvatarUrl: input.ownerAvatarUrl }),
      visibility: input.visibility ?? 'private',
      archived: false,
      defaultBranch,
      members: new Map((input.members ?? []).map(([user, level]) => [user.id, level])),
      branches: new Map([[defaultBranch, newSha()]]),
      mergeRequests: [],
      pipelines: [],
      statuses: [],
      deployTokens: [],
      accessTokens: [],
      accessTokenPolicy: 'allowed',
    };
    this.projects.push(project);
    return project;
  }

  addBranch(project: FakeProject, name: string, sha = newSha()): string {
    project.branches.set(name, sha);
    return sha;
  }

  addMergeRequest(
    project: FakeProject,
    input: Partial<Omit<FakeMergeRequest, 'id' | 'iid' | 'projectId'>> & { sourceBranch: string },
  ): FakeMergeRequest {
    const now = this.timestamp();
    const sha = input.sha ?? project.branches.get(input.sourceBranch) ?? newSha();
    if (!project.branches.has(input.sourceBranch)) project.branches.set(input.sourceBranch, sha);
    const merge: FakeMergeRequest = {
      id: this.id(),
      iid: project.mergeRequests.length + 1,
      projectId: project.id,
      sourceProjectId: input.sourceProjectId ?? project.id,
      title: input.title ?? 'A change',
      description: input.description ?? null,
      state: input.state ?? 'opened',
      draft: input.draft ?? false,
      author: input.author ?? null,
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch ?? project.defaultBranch,
      sha,
      startSha: input.startSha ?? project.branches.get(project.defaultBranch) ?? newSha(),
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
      closedAt: input.closedAt ?? null,
      mergedAt: input.mergedAt ?? null,
      detailedMergeStatus: input.detailedMergeStatus ?? 'mergeable',
      hasConflicts: input.hasConflicts ?? false,
      changesCount: input.changesCount ?? '1',
      headPipelineId: input.headPipelineId ?? null,
      commits: input.commits ?? [{ sha, message: 'A change\n', authorName: 'Ada', date: now }],
      reviewers: input.reviewers ?? [],
      approvals: input.approvals ?? [],
      discussions: input.discussions ?? [],
    };
    project.mergeRequests.push(merge);
    return merge;
  }

  addPipeline(
    project: FakeProject,
    input: {
      sha: string;
      status?: string;
      jobs?: Partial<FakeJob>[];
      bridges?: Partial<FakeJob>[];
    },
  ): FakePipeline {
    const job = (partial: Partial<FakeJob>): FakeJob => ({
      id: this.id(),
      name: partial.name ?? 'test',
      stage: partial.stage ?? 'test',
      status: partial.status ?? 'success',
      allowFailure: partial.allowFailure ?? false,
      retried: partial.retried ?? false,
      startedAt: partial.startedAt ?? this.timestamp(),
      finishedAt: partial.finishedAt ?? null,
    });
    const pipeline: FakePipeline = {
      id: this.id(),
      projectId: project.id,
      sha: input.sha,
      status: input.status ?? 'running',
      jobs: (input.jobs ?? []).map(job),
      bridges: (input.bridges ?? []).map(job),
    };
    project.pipelines.push(pipeline);
    return pipeline;
  }

  addStatus(
    project: FakeProject,
    input: Partial<FakeCommitStatus> & { sha: string; name: string },
  ): FakeCommitStatus {
    const status: FakeCommitStatus = {
      id: this.id(),
      sha: input.sha,
      name: input.name,
      status: input.status ?? 'success',
      allowFailure: input.allowFailure ?? false,
      pipelineId: input.pipelineId ?? null,
      description: input.description ?? null,
      targetUrl: input.targetUrl ?? null,
      createdAt: input.createdAt ?? this.timestamp(),
      startedAt: input.startedAt ?? null,
      finishedAt: input.finishedAt ?? null,
    };
    project.statuses.push(status);
    return status;
  }

  addDiscussion(
    merge: FakeMergeRequest,
    notes: Partial<FakeNote>[],
    individualNote = false,
  ): FakeDiscussion {
    const discussion: FakeDiscussion = {
      id: randomBytes(20).toString('hex'),
      individualNote,
      notes: notes.map((note) => ({
        id: this.id(),
        type: note.type ?? 'DiffNote',
        body: note.body ?? 'Please fix',
        author: note.author ?? 'reviewer',
        createdAt: note.createdAt ?? this.timestamp(),
        updatedAt: note.updatedAt ?? this.timestamp(),
        system: note.system ?? false,
        resolvable: note.resolvable ?? true,
        resolved: note.resolved ?? false,
        position:
          note.position === undefined
            ? {
                newPath: 'src/a.ts',
                oldPath: 'src/a.ts',
                newLine: 3,
                oldLine: null,
                headSha: merge.sha,
              }
            : note.position,
      })),
    };
    merge.discussions.push(discussion);
    return discussion;
  }

  /** Grants an OAuth token to a user directly, as if they had authorized `application`. */
  grant(
    user: FakeGitLabUser,
    scopes: string[] = ['api'],
    application?: FakeApplication,
  ): FakeOAuthToken {
    const app =
      application ??
      this.applications[0] ??
      this.addApplication({ redirectUri: 'https://app.example/cb' });
    return this.issueOAuth(app, user.id, scopes);
  }

  findUser(id: number): FakeGitLabUser | undefined {
    return this.users.find((user) => user.id === id);
  }

  /** Every OAuth access token that GitLab still accepts. */
  liveOAuthTokens(): FakeOAuthToken[] {
    return this.oauthTokens.filter((token) => !token.revoked && !this.oauthExpired(token));
  }

  /** Whether a project access token or deploy token value still works for git. */
  tokenWorks(value: string): boolean {
    for (const project of this.projects) {
      const deploy = project.deployTokens.find((token) => token.token === value);
      if (deploy !== undefined) return !deploy.revoked && !this.deployExpired(deploy);
      const access = project.accessTokens.find((token) => token.token === value);
      if (access !== undefined) return !access.revoked && !this.dateExpired(access.expiresAt);
    }
    return false;
  }

  failNext(fault: FakeFault): void {
    const times = fault.times ?? 1;
    if (times > 0) this.faults.push({ ...fault, times });
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  requestsTo(method: string, path: RegExp): FakeRequest[] {
    return this.requests.filter((request) => request.method === method && path.test(request.path));
  }

  // --- The browser's part of OAuth ---------------------------------------------------

  /**
   * Does what GitLab's authorization page does when `user` approves (or
   * denies): checks the authorization URL the server built and answers where
   * GitLab sends the browser.
   *
   * @throws Error when GitLab would show an error page instead of redirecting
   *   (unknown application, redirect URI or scope the application lacks).
   */
  authorize(authorizeUrl: string, user: FakeGitLabUser, options: { deny?: boolean } = {}): string {
    const url = new URL(authorizeUrl);
    if (url.origin !== new URL(this.url).origin || url.pathname !== '/oauth/authorize') {
      throw new Error(`not an authorization URL of this GitLab: ${url.origin}${url.pathname}`);
    }
    const params = url.searchParams;
    const application = this.applications.find((app) => app.uid === params.get('client_id'));
    if (application === undefined) throw new Error('unknown client_id');
    const redirectUri = params.get('redirect_uri') ?? '';
    if (redirectUri !== application.redirectUri) throw new Error('redirect_uri not registered');
    if (params.get('response_type') !== 'code') throw new Error('unsupported response_type');
    const scopes = (params.get('scope') ?? '').split(' ').filter((scope) => scope !== '');
    if (scopes.some((scope) => !application.scopes.includes(scope))) {
      throw new Error('scope not allowed for this application');
    }
    const back = new URL(redirectUri);
    const state = params.get('state');
    if (state !== null) back.searchParams.set('state', state);
    if (options.deny === true) {
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set(
        'error_description',
        'The resource owner or authorization server denied the request.',
      );
      return back.toString();
    }
    const code: FakeAuthorizationCode = {
      code: randomBytes(32).toString('hex'),
      applicationUid: application.uid,
      userId: user.id,
      redirectUri,
      scopes,
      challenge: params.get('code_challenge'),
      method: params.get('code_challenge_method'),
      expiresAt: this.now() + 10 * 60 * 1000,
      used: false,
    };
    this.codes.push(code);
    back.searchParams.set('code', code.code);
    return back.toString();
  }

  // --- HTTP -----------------------------------------------------------------------

  private async handle(incoming: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = incoming.method ?? 'GET';
    const url = new URL(incoming.url ?? '/', this.url);
    const request: FakeRequest = {
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers: incoming.headers,
      body: undefined,
      userId: null,
      status: 0,
    };
    this.requests.push(request);
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    let malformed = false;
    if (text !== '') {
      const type = incoming.headers['content-type'] ?? '';
      if (type.startsWith('application/x-www-form-urlencoded')) {
        request.body = Object.fromEntries(new URLSearchParams(text));
      } else {
        const parsed = parseJson(text);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          request.body = parsed as Record<string, unknown>;
        } else {
          malformed = true;
        }
      }
    }

    const fault = this.takeFault(request);
    if (fault?.delayMs !== undefined) await sleep(fault.delayMs);
    if (fault?.hang === true) return;
    if (fault?.reset === true) {
      incoming.socket.destroy();
      return;
    }

    let reply: Reply;
    if (fault?.status !== undefined) {
      reply = {
        status: fault.status,
        body: fault.body ?? null,
        rawBody: fault.rawBody,
        headers: fault.headers,
      };
    } else if (malformed) {
      reply = { status: 400, body: { error: 'Invalid JSON' } };
    } else if (url.pathname === '/oauth/token' && method === 'POST') {
      reply = this.oauthToken(request.body ?? {});
    } else if (url.pathname === '/oauth/revoke' && method === 'POST') {
      reply = this.oauthRevoke(request.body ?? {});
    } else if (url.pathname.startsWith('/api/v4/')) {
      const auth = this.authenticate(incoming.headers);
      if (auth.kind === 'oauth' || auth.kind === 'project_token') request.userId = auth.user.id;
      const segments = url.pathname
        .slice('/api/v4/'.length)
        .split('/')
        .map((segment) => decodeURIComponent(segment));
      reply = this.limited(auth) ?? this.route({ request, url, auth, segments });
    } else {
      reply = { status: 404, body: { error: '404 Not Found' } };
    }
    if (fault?.delayResponseMs !== undefined) await sleep(fault.delayResponseMs);
    this.send(response, request, reply);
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

  private send(response: ServerResponse, request: FakeRequest, reply: Reply): void {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      date: new Date(this.now()).toUTCString(),
      ...reply.headers,
    };
    const text =
      reply.rawBody ??
      (reply.body === null || reply.status === 204 ? '' : JSON.stringify(reply.body));
    request.status = reply.status;
    response.writeHead(reply.status, headers);
    response.end(text);
  }

  // --- OAuth ------------------------------------------------------------------------

  private oauthToken(body: Record<string, unknown>): Reply {
    const invalidClient: Reply = {
      status: 401,
      body: {
        error: 'invalid_client',
        error_description:
          'Client authentication failed due to unknown client, no client authentication included, or unsupported authentication method.',
      },
    };
    const invalidGrant: Reply = {
      status: 400,
      body: {
        error: 'invalid_grant',
        error_description:
          'The provided authorization grant is invalid, expired, revoked, does not match the redirection URI used in the authorization request, or was issued to another client.',
      },
    };
    const application = this.applications.find((app) => app.uid === body.client_id);
    if (application === undefined || application.secret !== body.client_secret)
      return invalidClient;

    if (body.grant_type === 'authorization_code') {
      const code = this.codes.find((candidate) => candidate.code === body.code);
      if (
        code === undefined ||
        code.used ||
        code.applicationUid !== application.uid ||
        code.expiresAt <= this.now() ||
        code.redirectUri !== body.redirect_uri
      ) {
        if (code !== undefined) code.used = true;
        return invalidGrant;
      }
      code.used = true;
      if (code.challenge !== null) {
        const verifier = typeof body.code_verifier === 'string' ? body.code_verifier : '';
        const computed =
          code.method === 'S256'
            ? createHash('sha256').update(verifier).digest('base64url')
            : verifier;
        if (computed !== code.challenge) return invalidGrant;
      }
      return {
        status: 200,
        body: this.tokenJson(this.issueOAuth(application, code.userId, code.scopes)),
      };
    }

    if (body.grant_type === 'refresh_token') {
      const previous = this.oauthTokens.find((token) => token.refreshToken === body.refresh_token);
      if (previous === undefined || previous.applicationUid !== application.uid)
        return invalidGrant;
      if (previous.refreshed || previous.revoked) return invalidGrant;
      const user = this.findUser(previous.userId);
      if (user === undefined || user.state !== 'active') return invalidGrant;
      previous.refreshed = true;
      previous.revoked = true;
      return {
        status: 200,
        body: this.tokenJson(this.issueOAuth(application, previous.userId, previous.scopes)),
      };
    }
    return { status: 400, body: { error: 'unsupported_grant_type' } };
  }

  private oauthRevoke(body: Record<string, unknown>): Reply {
    const value = typeof body.token === 'string' ? body.token : '';
    this.revocations.push({
      token: value,
      clientId: typeof body.client_id === 'string' ? body.client_id : null,
    });
    for (const token of this.oauthTokens) {
      if (token.accessToken === value || token.refreshToken === value) token.revoked = true;
    }
    return { status: 200, body: {} };
  }

  private issueOAuth(
    application: FakeApplication,
    userId: number,
    scopes: string[],
  ): FakeOAuthToken {
    const token: FakeOAuthToken = {
      accessToken: randomBytes(32).toString('hex'),
      refreshToken: randomBytes(32).toString('hex'),
      applicationUid: application.uid,
      userId,
      scopes,
      createdAt: Math.floor(this.now() / 1000),
      expiresIn: this.accessTokenTtlSeconds,
      revoked: false,
      refreshed: false,
    };
    this.oauthTokens.push(token);
    return token;
  }

  private tokenJson(token: FakeOAuthToken): Record<string, unknown> {
    return {
      access_token: token.accessToken,
      token_type: 'Bearer',
      expires_in: token.expiresIn,
      refresh_token: token.refreshToken,
      scope: token.scopes.join(' '),
      created_at: token.createdAt,
    };
  }

  private oauthExpired(token: FakeOAuthToken): boolean {
    return (token.createdAt + token.expiresIn) * 1000 <= this.now();
  }

  // --- Authentication and limits ------------------------------------------------------

  private authenticate(headers: IncomingHttpHeaders): Auth {
    const header = headers.authorization;
    const privateToken = headers['private-token'];
    const value =
      typeof privateToken === 'string'
        ? privateToken
        : header === undefined
          ? null
          : (/^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? '');
    if (value === null) return { kind: 'none' };
    const oauth = this.oauthTokens.find((token) => token.accessToken === value);
    if (oauth !== undefined) {
      const user = this.findUser(oauth.userId);
      if (oauth.revoked || user === undefined || user.state !== 'active') {
        return { kind: 'rejected', expired: false };
      }
      if (this.oauthExpired(oauth)) return { kind: 'rejected', expired: true };
      return { kind: 'oauth', token: oauth, user };
    }
    for (const project of this.projects) {
      const access = project.accessTokens.find((token) => token.token === value);
      if (access === undefined) continue;
      const user = this.findUser(access.userId);
      if (access.revoked || this.dateExpired(access.expiresAt) || user === undefined) {
        return { kind: 'rejected', expired: false };
      }
      return { kind: 'project_token', token: access, user };
    }
    return { kind: 'rejected', expired: false };
  }

  private limited(auth: Auth): Reply | null {
    if (auth.kind !== 'oauth') return null;
    const nowSeconds = Math.floor(this.now() / 1000);
    if (nowSeconds >= this.rateLimit.resetAt) {
      this.rateLimit.remaining = this.rateLimit.limit;
      this.rateLimit.resetAt = nowSeconds + 60;
    }
    if (this.rateLimit.remaining > 0) {
      this.rateLimit.remaining -= 1;
      return null;
    }
    return {
      status: 429,
      body: { message: 'Retry later' },
      headers: {
        'retry-after': String(Math.max(0, this.rateLimit.resetAt - nowSeconds)),
        'ratelimit-limit': String(this.rateLimit.limit),
        'ratelimit-remaining': '0',
        'ratelimit-reset': String(this.rateLimit.resetAt),
      },
    };
  }

  // --- Routes ---------------------------------------------------------------------------

  private route(call: Call): Reply {
    const { auth } = call;
    if (auth.kind === 'none') return this.anonymous(call);
    if (auth.kind === 'rejected') {
      return {
        status: 401,
        body: auth.expired
          ? {
              error: 'invalid_token',
              error_description:
                'Token is expired. You can either do re-authorization or token refresh.',
            }
          : { message: '401 Unauthorized' },
        headers: {
          'www-authenticate': 'Bearer realm="Protected by OAuth 2.0", error="invalid_token"',
        },
      };
    }
    const scopes = auth.kind === 'oauth' ? auth.token.scopes : auth.token.scopes;
    const write = call.request.method !== 'GET';
    if (!scopes.includes('api') && !(scopes.includes('read_api') && !write)) {
      return {
        status: 403,
        body: {
          error: 'insufficient_scope',
          error_description:
            'The request requires higher privileges than provided by the access token.',
          scope: 'api',
        },
      };
    }
    const [first, second, third, fourth, fifth, sixth, seventh] = call.segments;
    const method = call.request.method;
    const user = auth.user;

    if (first === 'user' && second === undefined && method === 'GET') return this.currentUser(user);
    if (first === 'version' && second === undefined && method === 'GET') {
      return { status: 200, body: { version: this.version, revision: 'abc123' } };
    }
    if (first === 'users' && second !== undefined && third === undefined) {
      return this.adminUser(call, auth, Number(second));
    }
    if (first !== 'projects' || second === undefined) return notFound('404 Not Found');

    const project = this.findProject(second);
    if (project === undefined || !this.canSee(user, project))
      return notFound('404 Project Not Found');
    const level = this.levelOf(user, project);

    if (third === undefined && method === 'GET')
      return { status: 200, body: this.projectJson(project) };

    if (
      third === 'repository' &&
      fourth === 'branches' &&
      fifth !== undefined &&
      sixth === undefined &&
      method === 'GET'
    ) {
      const sha = project.branches.get(fifth);
      if (sha === undefined) return notFound('404 Branch Not Found');
      return {
        status: 200,
        body: {
          name: fifth,
          commit: { id: sha, short_id: sha.slice(0, 8) },
          merged: false,
          protected: false,
          default: fifth === project.defaultBranch,
        },
      };
    }

    if (
      third === 'repository' &&
      fourth === 'commits' &&
      fifth !== undefined &&
      sixth === 'statuses' &&
      method === 'GET'
    ) {
      return this.page(call, this.commitStatuses(project, fifth, call.request.query));
    }

    if (
      third === 'pipelines' &&
      fourth !== undefined &&
      (fifth === 'jobs' || fifth === 'bridges') &&
      sixth === undefined &&
      method === 'GET'
    ) {
      const pipeline = project.pipelines.find((candidate) => candidate.id === Number(fourth));
      if (pipeline === undefined) return notFound('404 Not found');
      const includeRetried = call.request.query.include_retried === 'true';
      const jobs = (fifth === 'jobs' ? pipeline.jobs : pipeline.bridges).filter(
        (job) => includeRetried || !job.retried,
      );
      return this.page(
        call,
        jobs.map((job) => this.jobJson(project, pipeline, job)),
      );
    }

    if (third === 'merge_requests')
      return this.mergeRequests(call, project, level, fourth, fifth, sixth);

    if (third === 'deploy_tokens') return this.deployTokens(call, project, level, fourth, fifth);
    if (third === 'access_tokens')
      return this.accessTokens(call, auth, project, level, fourth, fifth, sixth ?? seventh);

    return notFound('404 Not Found');
  }

  private currentUser(user: FakeGitLabUser): Reply {
    const body: Record<string, unknown> = {
      id: user.id,
      username: user.username,
      name: user.name,
      state: user.state,
      web_url: `${this.web}/${user.username}`,
      bot: user.bot,
    };
    if (user.isAdmin) body.is_admin = true;
    return { status: 200, body };
  }

  private adminUser(
    call: Call,
    auth: Auth & { kind: 'oauth' | 'project_token' },
    id: number,
  ): Reply {
    const target = this.findUser(id);
    const admin =
      auth.user.isAdmin &&
      (!this.adminMode || (auth.kind === 'oauth' && auth.token.scopes.includes('admin_mode')));
    if (call.request.method === 'PUT') {
      if (!admin) return { status: 403, body: { message: '403 Forbidden' } };
      if (target === undefined) return notFound('404 User Not Found');
      const external = call.request.body?.external;
      if (external === true || external === 'true') {
        if (!target.bot || this.externalSticksOnBots) target.external = true;
      } else if (external === false || external === 'false') {
        target.external = false;
      }
      return { status: 200, body: this.userJson(target, true) };
    }
    if (call.request.method !== 'GET') return notFound('404 Not Found');
    if (target === undefined) return notFound('404 User Not Found');
    return { status: 200, body: this.userJson(target, admin) };
  }

  private userJson(user: FakeGitLabUser, admin: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      id: user.id,
      username: user.username,
      name: user.name,
      state: user.state,
      bot: user.bot,
      web_url: `${this.web}/${user.username}`,
    };
    if (admin) {
      body.is_admin = user.isAdmin;
      body.external = user.external;
    }
    return body;
  }

  private mergeRequests(
    call: Call,
    project: FakeProject,
    level: number,
    iidText: string | undefined,
    part: string | undefined,
    extra: string | undefined,
  ): Reply {
    const method = call.request.method;
    if (iidText === undefined) {
      if (method === 'GET') {
        const query = call.request.query;
        const items = project.mergeRequests
          .filter(
            (merge) =>
              query.source_branch === undefined || merge.sourceBranch === query.source_branch,
          )
          .filter(
            (merge) =>
              query.state === undefined || query.state === 'all' || merge.state === query.state,
          )
          .sort((a, b) => b.id - a.id)
          .map((merge) => this.mergeJson(project, merge, false));
        return this.page(call, items);
      }
      if (method === 'POST') {
        if (level < ACCESS.developer) return { status: 403, body: { message: '403 Forbidden' } };
        return this.createMergeRequest(call, project);
      }
      return notFound('404 Not Found');
    }
    const merge = project.mergeRequests.find((candidate) => candidate.iid === Number(iidText));
    if (merge === undefined || extra !== undefined) return notFound('404 Not found');
    if (part === 'merge' && method === 'PUT')
      return this.acceptMergeRequest(call, project, level, merge);
    if (part === undefined && method === 'PUT') {
      if (level < ACCESS.developer) return { status: 403, body: { message: '403 Forbidden' } };
      const body = (call.request.body ?? {}) as { title?: unknown; description?: unknown };
      if (typeof body.title === 'string') {
        merge.title = body.title;
        // GitLab reads the draft state from the title's prefix.
        merge.draft = /^\s*(\[draft\]|\(draft\)|draft:|draft\s+-|wip:)/i.test(body.title);
      }
      if (typeof body.description === 'string') merge.description = body.description;
      return { status: 200, body: this.mergeJson(project, merge, true) };
    }
    if (method !== 'GET') return notFound('404 Not Found');
    if (part === undefined) return { status: 200, body: this.mergeJson(project, merge, true) };
    if (part === 'commits') {
      return this.page(
        call,
        [...merge.commits].reverse().map((commit) => ({
          id: commit.sha,
          short_id: commit.sha.slice(0, 8),
          title: commit.message.split('\n')[0],
          message: commit.message,
          author_name: commit.authorName,
          author_email: `${commit.authorName.toLowerCase()}@example.com`,
          authored_date: commit.date,
          committed_date: commit.date,
          web_url: `${this.web}/${project.path}/-/commit/${commit.sha}`,
        })),
      );
    }
    if (part === 'reviewers') {
      return {
        status: 200,
        body: merge.reviewers.map((reviewer) => ({
          user: this.userRef(reviewer.username),
          state: reviewer.state,
          created_at: merge.createdAt,
        })),
      };
    }
    if (part === 'approvals') {
      return {
        status: 200,
        body: {
          id: merge.id,
          iid: merge.iid,
          project_id: project.id,
          approved: merge.approvals.length > 0,
          approved_by: merge.approvals.map((approval) => {
            const entry: Record<string, unknown> = { user: this.userRef(approval.username) };
            if (approval.approvedAt !== null) entry.approved_at = approval.approvedAt;
            return entry;
          }),
        },
      };
    }
    if (part === 'discussions') {
      return this.page(
        call,
        merge.discussions.map((discussion) => ({
          id: discussion.id,
          individual_note: discussion.individualNote,
          notes: discussion.notes.map((note) => ({
            id: note.id,
            type: note.type,
            body: note.body,
            author: this.userRef(note.author),
            created_at: note.createdAt,
            updated_at: note.updatedAt,
            system: note.system,
            noteable_type: 'MergeRequest',
            resolvable: note.resolvable,
            resolved: note.resolved,
            position:
              note.position === null
                ? undefined
                : {
                    base_sha: merge.startSha,
                    start_sha: merge.startSha,
                    head_sha: note.position.headSha,
                    old_path: note.position.oldPath,
                    new_path: note.position.newPath,
                    position_type: 'text',
                    old_line: note.position.oldLine,
                    new_line: note.position.newLine,
                  },
          })),
        })),
      );
    }
    return notFound('404 Not Found');
  }

  private createMergeRequest(call: Call, project: FakeProject): Reply {
    const body = call.request.body ?? {};
    const source = typeof body.source_branch === 'string' ? body.source_branch : '';
    const target = typeof body.target_branch === 'string' ? body.target_branch : '';
    const title = typeof body.title === 'string' ? body.title : '';
    if (title === '' || source === '' || target === '') {
      return {
        status: 400,
        body: { message: { base: ['title, source_branch and target_branch are required'] } },
      };
    }
    if (!project.branches.has(source) || !project.branches.has(target)) {
      return { status: 422, body: { message: ['Source branch does not exist'] } };
    }
    const open = project.mergeRequests.find(
      (merge) => merge.sourceBranch === source && merge.state === 'opened',
    );
    if (open !== undefined) {
      return {
        status: 409,
        body: {
          message: [
            `Another open merge request already exists for this source branch: !${open.iid}`,
          ],
        },
      };
    }
    const author = call.auth.kind === 'oauth' ? call.auth.user.username : null;
    const merge = this.addMergeRequest(project, {
      sourceBranch: source,
      targetBranch: target,
      title,
      description: typeof body.description === 'string' ? body.description : null,
      draft: /^(draft:|\[draft\]|\(draft\))/i.test(title),
      author,
      detailedMergeStatus: 'checking',
    });
    return { status: 201, body: this.mergeJson(project, merge, true) };
  }

  private commitStatuses(
    project: FakeProject,
    sha: string,
    query: Record<string, string>,
  ): unknown[] {
    const filterByPipeline = versionAtLeast(this.version, 17, 9) && query.pipeline_id !== undefined;
    const pipelineId = Number(query.pipeline_id);
    const all: Record<string, unknown>[] = [];
    for (const pipeline of project.pipelines.filter((candidate) => candidate.sha === sha)) {
      if (filterByPipeline && pipeline.id !== pipelineId) continue;
      for (const job of [...pipeline.jobs, ...pipeline.bridges]) {
        all.push({
          id: job.id,
          sha,
          ref: null,
          status: job.status,
          name: job.name,
          target_url: `${this.web}/${project.path}/-/jobs/${job.id}`,
          description: null,
          created_at: job.startedAt,
          started_at: job.startedAt,
          finished_at: job.finishedAt,
          allow_failure: job.allowFailure,
          pipeline_id: pipeline.id,
          retried: job.retried,
        });
      }
    }
    for (const status of project.statuses.filter((candidate) => candidate.sha === sha)) {
      if (filterByPipeline && status.pipelineId !== pipelineId) continue;
      all.push({
        id: status.id,
        sha,
        ref: null,
        status: status.status,
        name: status.name,
        target_url: status.targetUrl,
        description: status.description,
        created_at: status.createdAt,
        started_at: status.startedAt,
        finished_at: status.finishedAt,
        allow_failure: status.allowFailure,
        pipeline_id: status.pipelineId,
        retried: false,
      });
    }
    if (query.all === 'true') return all;
    // The latest of each name, as GitLab without `all`.
    const latest = new Map<string, Record<string, unknown>>();
    for (const status of all) {
      if (status.retried === true) continue;
      const name = String(status.name);
      const known = latest.get(name);
      if (known === undefined || Number(known.id) < Number(status.id)) latest.set(name, status);
    }
    return [...latest.values()].map(({ retried: _retried, ...rest }) => rest);
  }

  private deployTokens(
    call: Call,
    project: FakeProject,
    level: number,
    idText: string | undefined,
    extra: string | undefined,
  ): Reply {
    if (level < ACCESS.maintainer) return { status: 403, body: { message: '403 Forbidden' } };
    const method = call.request.method;
    if (idText === undefined && method === 'POST') {
      const body = call.request.body ?? {};
      const scopes = Array.isArray(body.scopes) ? body.scopes.map(String) : [];
      if (typeof body.name !== 'string' || scopes.length === 0) {
        return { status: 400, body: { message: { name: ['is missing'] } } };
      }
      if (
        scopes.some(
          (scope) =>
            ![
              'read_repository',
              'read_registry',
              'write_registry',
              'read_package_registry',
              'write_package_registry',
              'read_virtual_registry',
              'write_virtual_registry',
            ].includes(scope),
        )
      ) {
        return { status: 400, body: { error: 'scopes does not have a valid value' } };
      }
      const expiresAt = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : null;
      if (expiresAt !== null && !Number.isFinite(expiresAt)) {
        return { status: 400, body: { error: 'expires_at is invalid' } };
      }
      const id = this.id();
      const token: FakeDeployToken = {
        id,
        projectId: project.id,
        name: body.name,
        username:
          typeof body.username === 'string' && body.username !== ''
            ? body.username
            : `gitlab+deploy-token-${id}`,
        token: `gldt-${randomToken(20)}`,
        scopes,
        expiresAt: expiresAt === null ? null : new Date(expiresAt).toISOString(),
        revoked: false,
      };
      project.deployTokens.push(token);
      return { status: 201, body: { ...this.deployJson(token), token: token.token } };
    }
    if (idText === undefined || extra !== undefined) return notFound('404 Not Found');
    const token = project.deployTokens.find((candidate) => candidate.id === Number(idText));
    if (token === undefined) return notFound('404 Not found');
    if (method === 'GET') return { status: 200, body: this.deployJson(token) };
    if (method === 'DELETE') {
      // GitLab deletes the token: it is gone, not merely revoked.
      project.deployTokens.splice(project.deployTokens.indexOf(token), 1);
      token.revoked = true;
      this.revokedDeployTokens.push(token);
      return { status: 204, body: null };
    }
    return notFound('404 Not Found');
  }

  /** Deploy tokens deleted through the API (no longer listed by their project). */
  readonly revokedDeployTokens: FakeDeployToken[] = [];

  private deployJson(token: FakeDeployToken): Record<string, unknown> {
    return {
      id: token.id,
      name: token.name,
      username: token.username,
      expires_at: token.expiresAt,
      revoked: token.revoked,
      expired: this.deployExpired(token),
      scopes: token.scopes,
    };
  }

  private deployExpired(token: FakeDeployToken): boolean {
    return token.expiresAt !== null && Date.parse(token.expiresAt) <= this.now();
  }

  private accessTokens(
    call: Call,
    auth: Auth & { kind: 'oauth' | 'project_token' },
    project: FakeProject,
    level: number,
    idText: string | undefined,
    action: string | undefined,
    extra: string | undefined,
  ): Reply {
    if (level < ACCESS.maintainer) return { status: 403, body: { message: '403 Forbidden' } };
    if (auth.kind === 'oauth' && !this.projectAccessTokensAcceptOAuth) {
      return { status: 403, body: { message: '403 Forbidden' } };
    }
    const method = call.request.method;
    const body = call.request.body ?? {};
    if (idText === undefined && method === 'POST') {
      if (project.accessTokenPolicy !== 'allowed') {
        return {
          status: project.accessTokenPolicy.status,
          body: { message: project.accessTokenPolicy.message },
        };
      }
      const scopes = Array.isArray(body.scopes) ? body.scopes.map(String) : [];
      const expiresAt = typeof body.expires_at === 'string' ? body.expires_at : '';
      if (
        typeof body.name !== 'string' ||
        scopes.length === 0 ||
        !/^\d{4}-\d{2}-\d{2}$/.test(expiresAt)
      ) {
        return { status: 400, body: { message: { name: ['is missing'] } } };
      }
      if (
        this.dateExpired(expiresAt) ||
        Date.parse(`${expiresAt}T00:00:00Z`) > this.now() + 400 * DAY_MS
      ) {
        return { status: 400, body: { message: 'Expiration date must be in the future' } };
      }
      const accessLevel = Number(body.access_level ?? ACCESS.maintainer);
      const bot: FakeGitLabUser = {
        id: this.id(),
        username: `project_${project.id}_bot_${randomBytes(16).toString('hex')}`,
        name: body.name,
        isAdmin: false,
        external: false,
        bot: true,
        state: 'active',
      };
      this.users.push(bot);
      project.members.set(bot.id, accessLevel);
      const id = this.id();
      const token: FakeProjectAccessToken = {
        id,
        projectId: project.id,
        name: body.name,
        token: `glpat-${randomToken(20)}`,
        scopes,
        accessLevel,
        expiresAt,
        userId: bot.id,
        revoked: false,
        familyId: id,
      };
      project.accessTokens.push(token);
      return { status: 201, body: { ...this.accessJson(token), token: token.token } };
    }
    if (idText === undefined || extra !== undefined) return notFound('404 Not Found');
    const token = project.accessTokens.find((candidate) => candidate.id === Number(idText));
    if (token === undefined) return notFound('404 Not Found');
    if (action === undefined && method === 'GET')
      return { status: 200, body: this.accessJson(token) };
    if (action === undefined && method === 'DELETE') {
      token.revoked = true;
      return { status: 204, body: null };
    }
    if (action === 'rotate' && method === 'POST') {
      if (token.revoked) {
        // Reuse detection: rotating a revoked token revokes its whole family.
        for (const member of project.accessTokens) {
          if (member.familyId === token.familyId) member.revoked = true;
        }
        return { status: 400, body: { message: '400 Bad request - Token already revoked' } };
      }
      const expiresAt =
        typeof body.expires_at === 'string' ? body.expires_at : formatDate(this.now() + 7 * DAY_MS);
      token.revoked = true;
      const rotated: FakeProjectAccessToken = {
        ...token,
        id: this.id(),
        token: `glpat-${randomToken(20)}`,
        expiresAt,
        revoked: false,
      };
      project.accessTokens.push(rotated);
      return { status: 200, body: { ...this.accessJson(rotated), token: rotated.token } };
    }
    return notFound('404 Not Found');
  }

  private accessJson(token: FakeProjectAccessToken): Record<string, unknown> {
    const expired = this.dateExpired(token.expiresAt);
    return {
      id: token.id,
      name: token.name,
      revoked: token.revoked,
      created_at: this.timestamp(),
      scopes: token.scopes,
      user_id: token.userId,
      active: !token.revoked && !expired,
      expires_at: token.expiresAt,
      access_level: token.accessLevel,
    };
  }

  // --- JSON ------------------------------------------------------------------------------

  /** `PUT /projects/:id/merge_requests/:iid/merge`, with GitLab's refusals. */
  private acceptMergeRequest(
    call: Call,
    project: FakeProject,
    level: number,
    merge: FakeMergeRequest,
  ): Reply {
    if (level < ACCESS.developer) return { status: 403, body: { message: '403 Forbidden' } };
    const body = call.request.body ?? {};
    if (merge.state !== 'opened' || merge.draft || merge.detailedMergeStatus !== 'mergeable') {
      return { status: 405, body: { message: '405 Method Not Allowed' } };
    }
    if (typeof body.sha === 'string' && body.sha !== merge.sha) {
      return { status: 409, body: { message: 'SHA does not match HEAD of source branch' } };
    }
    const squash = body.squash === true;
    if (squash && project.squashOption === 'never') {
      return { status: 422, body: { message: 'Squash is not allowed in this project' } };
    }
    const at = new Date(this.now()).toISOString();
    const commit = newSha();
    merge.state = 'merged';
    merge.mergedAt = at;
    merge.updatedAt = at;
    project.branches.set(merge.targetBranch, commit);
    return {
      status: 200,
      body: {
        ...this.mergeJson(project, merge, true),
        merge_commit_sha: project.mergeMethod === 'ff' ? null : commit,
        squash_commit_sha: squash ? commit : null,
      },
    };
  }

  private projectJson(project: FakeProject): Record<string, unknown> {
    const name = project.path.split('/').at(-1) ?? project.path;
    return {
      id: project.id,
      name,
      path: name,
      path_with_namespace: project.path,
      namespace: {
        full_path: project.path.split('/').slice(0, -1).join('/'),
        kind: 'group',
        avatar_url: project.ownerAvatarUrl,
      },
      default_branch: project.defaultBranch,
      visibility: project.visibility,
      archived: project.archived,
      http_url_to_repo: `${this.web}/${project.path}.git`,
      web_url: `${this.web}/${project.path}`,
      merge_method: project.mergeMethod ?? 'merge',
      squash_option: project.squashOption ?? 'default_off',
    };
  }

  private mergeJson(
    project: FakeProject,
    merge: FakeMergeRequest,
    single: boolean,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      id: merge.id,
      iid: merge.iid,
      project_id: project.id,
      title: merge.title,
      description: merge.description,
      state: merge.state,
      created_at: merge.createdAt,
      updated_at: merge.updatedAt,
      merged_at: merge.mergedAt,
      closed_at: merge.closedAt,
      target_branch: merge.targetBranch,
      source_branch: merge.sourceBranch,
      source_project_id: merge.sourceProjectId,
      target_project_id: project.id,
      author: merge.author === null ? null : this.userRef(merge.author),
      draft: merge.draft,
      work_in_progress: merge.draft,
      sha: merge.sha,
      web_url: `${this.web}/${project.path}/-/merge_requests/${merge.iid}`,
      detailed_merge_status: merge.detailedMergeStatus,
      has_conflicts: merge.hasConflicts,
      merge_status: 'can_be_merged',
    };
    if (single) {
      body.changes_count = merge.changesCount;
      body.diff_refs = { base_sha: merge.startSha, head_sha: merge.sha, start_sha: merge.startSha };
      const pipeline =
        merge.headPipelineId === null
          ? undefined
          : this.projects
              .flatMap((candidate) => candidate.pipelines)
              .find((candidate) => candidate.id === merge.headPipelineId);
      body.head_pipeline =
        pipeline === undefined
          ? null
          : {
              id: pipeline.id,
              project_id: pipeline.projectId,
              sha: pipeline.sha,
              status: pipeline.status,
            };
    }
    return body;
  }

  private jobJson(
    project: FakeProject,
    pipeline: FakePipeline,
    job: FakeJob,
  ): Record<string, unknown> {
    return {
      id: job.id,
      name: job.name,
      stage: job.stage,
      status: job.status,
      allow_failure: job.allowFailure,
      web_url: `${this.web}/${project.path}/-/jobs/${job.id}`,
      created_at: job.startedAt,
      started_at: job.startedAt,
      finished_at: job.finishedAt,
      pipeline: { id: pipeline.id, project_id: pipeline.projectId, sha: pipeline.sha },
    };
  }

  private userRef(username: string): Record<string, unknown> {
    const user = this.users.find((candidate) => candidate.username === username);
    return {
      id: user?.id ?? 1,
      username,
      name: user?.name ?? username,
      web_url: `${this.web}/${username}`,
    };
  }

  /** One page of a list, with GitLab's `Link`, `X-Next-Page` and `X-Total` headers. */
  private page(call: Call, items: unknown[]): Reply {
    const perPage = Math.min(
      Math.max(Number(call.request.query.per_page ?? 20) || 20, 1),
      PAGE_LIMIT,
    );
    const page = Math.max(Number(call.request.query.page ?? 1) || 1, 1);
    const slice = items.slice((page - 1) * perPage, page * perPage);
    const headers: Record<string, string> = {
      'x-page': String(page),
      'x-per-page': String(perPage),
      'x-total': String(items.length),
    };
    if (page * perPage < items.length) {
      const next = new URL(call.url.href);
      next.searchParams.set('page', String(page + 1));
      next.searchParams.set('per_page', String(perPage));
      headers.link = `<${next.href}>; rel="next"`;
      headers['x-next-page'] = String(page + 1);
    } else {
      headers['x-next-page'] = '';
    }
    return { status: 200, body: slice, headers };
  }

  // --- Helpers ---------------------------------------------------------------------------

  /** Makes an old path resolve to an existing project, as after a rename. */
  addProjectAlias(oldPath: string, project: FakeProject): void {
    this.projectAliases.set(oldPath.toLowerCase(), project);
  }

  private findProject(idOrPath: string): FakeProject | undefined {
    return /^\d+$/.test(idOrPath)
      ? this.projects.find((project) => project.id === Number(idOrPath))
      : (this.projects.find((project) => project.path.toLowerCase() === idOrPath.toLowerCase()) ??
          this.projectAliases.get(idOrPath.toLowerCase()));
  }

  /**
   * GitLab without a credential: reads of a public project's merge requests
   * and issues; anything else, or a project that is not public, as GitLab
   * answers it (404 for a project it hides, 401 otherwise).
   */
  private anonymous(call: Call): Reply {
    const [first, second, third, fourth, fifth] = call.segments;
    if (call.request.method !== 'GET' || first !== 'projects' || second === undefined) {
      return { status: 401, body: { message: '401 Unauthorized' } };
    }
    const project = this.findProject(second);
    if (project === undefined || project.visibility !== 'public') {
      return notFound('404 Project Not Found');
    }
    this.anonymousReads += 1;
    if (third === 'merge_requests' && fourth !== undefined && fifth === undefined) {
      const merge = project.mergeRequests.find((candidate) => candidate.iid === Number(fourth));
      return merge === undefined
        ? notFound('404 Not found')
        : { status: 200, body: this.mergeJson(project, merge, true) };
    }
    if (third === 'issues' && fourth !== undefined && fifth === undefined) {
      const issue = project.issues?.find((candidate) => candidate.iid === Number(fourth));
      return issue === undefined
        ? notFound('404 Not found')
        : {
            status: 200,
            body: {
              ...issue,
              web_url: `${this.web}/${project.path}/-/issues/${String(issue.iid)}`,
              assignees: [],
              author: { username: 'reporter' },
              created_at: '2026-12-01T00:00:00.000Z',
              updated_at: '2026-12-02T00:00:00.000Z',
              user_notes_count: 3,
            },
          };
    }
    return { status: 401, body: { message: '401 Unauthorized' } };
  }

  /** Reads answered without a credential (public projects). */
  anonymousReads = 0;

  private levelOf(user: FakeGitLabUser, project: FakeProject): number {
    return project.members.get(user.id) ?? 0;
  }

  /** GitLab's visibility rules: an internal user (bots included) sees Internal projects; an External one does not. */
  private canSee(user: FakeGitLabUser, project: FakeProject): boolean {
    if (user.isAdmin || this.levelOf(user, project) > 0) return true;
    if (project.visibility === 'public') return true;
    return project.visibility === 'internal' && !user.external;
  }

  /** Whether a date-only expiry (00:00 UTC) has passed. */
  private dateExpired(date: string | null): boolean {
    return date !== null && Date.parse(`${date}T00:00:00Z`) <= this.now();
  }

  private id(): number {
    this.nextId += 1;
    return this.nextId;
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

function notFound(message: string): Reply {
  return { status: 404, body: { message } };
}

function newSha(): string {
  return randomBytes(20).toString('hex');
}

function randomToken(length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  return Array.from(randomBytes(length), (byte) => alphabet[byte % alphabet.length]).join('');
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function versionAtLeast(version: string, major: number, minor: number): boolean {
  const match = /^(\d+)\.(\d+)/.exec(version);
  if (match === null) return false;
  const [actualMajor, actualMinor] = [Number(match[1]), Number(match[2])];
  return actualMajor > major || (actualMajor === major && actualMinor >= minor);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}
