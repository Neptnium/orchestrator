import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ACCESS,
  FakeGitLab,
  type FakeGitLabUser,
  type FakeOAuthToken,
  type FakeProject,
} from '../../test/fake-gitlab.js';
import { ServerSecrets } from '../common/secrets.js';
import {
  GitHostError,
  type GitHostErrorKind,
  GitHostMergeRefusal,
} from '../git-host/git-host-provider.js';
import {
  GITLAB_PROJECT_TOKEN_USERNAME,
  GITLAB_SANDBOX_TOKEN_LIFETIME_MS,
  GitLabGitHostProvider,
  type GitLabGitHostProviderOptions,
  gitLabTokenExpiry,
  type GitLabTokenSource,
} from './gitlab-git-host-provider.js';
import { GITLAB_SECRET_FORMATS } from './gitlab-token-formats.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

let fake: FakeGitLab;
let maintainer: FakeGitLabUser;
let project: FakeProject;
let grant: FakeOAuthToken;
let renewals: string[];
let externalChecks: number;

/** A token source over the fake's grant; `renew` issues a fresh grant. */
function tokenSource(): GitLabTokenSource {
  return {
    accessToken: () => Promise.resolve(grant.accessToken),
    renew: (rejected) => {
      renewals.push(rejected);
      grant = fake.grant(maintainer, grant.scopes);
      return Promise.resolve(grant.accessToken);
    },
  };
}

function provider(options: Partial<GitLabGitHostProviderOptions> = {}): GitLabGitHostProvider {
  return new GitLabGitHostProvider({
    baseUrl: fake.url,
    tokens: tokenSource(),
    version: fake.version,
    pushConfinement: null,
    userAgent: 'test',
    onExternalNotConfirmed: () => {
      externalChecks += 1;
    },
    http: { maxRetries: 1, maxRetryWaitMs: 5_000, sleep: () => Promise.resolve() },
    ...options,
  });
}

async function failure(promise: Promise<unknown>): Promise<GitHostError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof GitHostError) return error;
    throw error;
  }
  throw new Error('expected a GitHostError');
}

async function kindOf(promise: Promise<unknown>): Promise<GitHostErrorKind> {
  return (await failure(promise)).kind;
}

const repo = { owner: 'acme/platform', name: 'widgets' };

beforeEach(async () => {
  fake = await FakeGitLab.start();
  maintainer = fake.addUser({ username: 'svc' });
  project = fake.addProject({
    path: 'acme/platform/widgets',
    members: [[maintainer, ACCESS.maintainer]],
  });
  grant = fake.grant(maintainer);
  renewals = [];
  externalChecks = 0;
});

afterEach(async () => {
  await fake.close();
});

describe('repositories and branches', () => {
  it('names a project of its own host, nested groups kept, and nothing else', () => {
    const gitlab = provider();
    expect(gitlab.repositoryOf(`${fake.url}/acme/platform/widgets.git`)).toEqual(repo);
    expect(gitlab.repositoryOf('https://gitlab.example/acme/widgets')).toBeNull();
    expect(gitlab.repositoryOf(`${fake.url}/acme/-/widgets`)).toBeNull();
  });

  it('reads a project by its encoded path', async () => {
    const found = await provider().getRepository(repo);
    expect(found).toMatchObject({
      id: String(project.id),
      owner: 'acme/platform',
      name: 'widgets',
      private: true,
      defaultBranch: 'main',
      cloneUrl: `${fake.url}/acme/platform/widgets.git`,
    });
    expect(fake.requests.at(-1)?.path).toBe('/api/v4/projects/acme%2Fplatform%2Fwidgets');
  });

  it('reads a branch, null when missing, not_found for a project it cannot see', async () => {
    const sha = fake.addBranch(project, 'feature/x');
    const gitlab = provider();
    expect(await gitlab.getBranch(repo, 'feature/x')).toEqual({ name: 'feature/x', sha });
    expect(await gitlab.getBranch(repo, 'nope')).toBeNull();
    fake.addProject({ path: 'other/secret' });
    expect(await kindOf(gitlab.getBranch({ owner: 'other', name: 'secret' }, 'main'))).toBe(
      'not_found',
    );
  });

  it('refuses a path GitLab cannot have before calling', async () => {
    expect(await kindOf(provider().getRepository({ owner: '../x', name: 'y' }))).toBe('validation');
  });
});

describe('merge requests', () => {
  it('maps a merge request, its mergeability and its head pipeline', async () => {
    const mergeSha = 'a'.repeat(40);
    const pipeline = fake.addPipeline(project, { sha: mergeSha, jobs: [{ name: 'test' }] });
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      title: 'Add widgets',
      draft: true,
      author: 'ada',
      changesCount: '1000+',
      detailedMergeStatus: 'not_approved',
      headPipelineId: pipeline.id,
    });
    const details = await provider().getPullRequest(repo, merge.iid);
    expect(details).toMatchObject({
      number: merge.iid,
      title: 'Add widgets',
      state: 'open',
      draft: true,
      author: 'ada',
      head: { ref: 'feature/x', sha: merge.sha, repository: repo },
      base: { ref: 'main', sha: merge.startSha },
      changedFiles: null,
      additions: null,
      mergeability: { mergeable: true, state: 'blocked' },
      // The pipeline's own commit (a merged-results pipeline), not the branch head.
      checksSource: {
        kind: 'pipeline',
        projectId: String(project.id),
        pipelineId: String(pipeline.id),
        sha: mergeSha,
      },
    });
  });

  it('reads merged, closed and locked states', async () => {
    const gitlab = provider();
    const merged = fake.addMergeRequest(project, {
      sourceBranch: 'a',
      state: 'merged',
      mergedAt: '2026-12-01T00:00:00.000Z',
    });
    const locked = fake.addMergeRequest(project, { sourceBranch: 'b', state: 'locked' });
    const read = await gitlab.getPullRequest(repo, merged.iid);
    expect(read.state).toBe('merged');
    expect(read.closedAt).toBe('2026-12-01T00:00:00.000Z');
    expect((await gitlab.getPullRequest(repo, locked.iid)).state).toBe('open');
  });

  it('finds the merge requests of a branch of the project itself, newest first', async () => {
    const older = fake.addMergeRequest(project, { sourceBranch: 'feature/x', state: 'closed' });
    const newer = fake.addMergeRequest(project, { sourceBranch: 'feature/x' });
    fake.addMergeRequest(project, { sourceBranch: 'feature/x', sourceProjectId: 99_999 });
    fake.addMergeRequest(project, { sourceBranch: 'other' });
    const gitlab = provider();
    const open = await gitlab.findPullRequestsByHead(repo, { branch: 'feature/x' });
    expect(open.map((pull) => pull.number)).toEqual([newer.iid]);
    const all = await gitlab.findPullRequestsByHead(repo, { branch: 'feature/x', state: 'all' });
    expect(all.map((pull) => pull.number)).toEqual([newer.iid, older.iid]);
    expect(
      await gitlab.findPullRequestsByHead(repo, { branch: 'feature/x', owner: 'fork' }),
    ).toEqual([]);
  });

  it('opens a draft with the Draft: prefix, the target commit filled in', async () => {
    fake.addBranch(project, 'feature/x');
    const details = await provider().createPullRequest(repo, {
      title: 'Add widgets',
      head: 'feature/x',
      base: 'main',
      body: 'Why',
      draft: true,
    });
    expect(details.title).toBe('Draft: Add widgets');
    expect(details.draft).toBe(true);
    expect(details.base.sha).toBe(project.branches.get('main'));
    expect(details.mergeability).toEqual({ mergeable: null, state: 'unknown' });
  });

  it('changes the title and description, and the draft state through the title prefix', async () => {
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      title: 'Draft: Old',
      draft: true,
    });
    const gitlab = provider();
    // A new title keeps the draft state.
    let details = await gitlab.updatePullRequest(repo, merge.iid, {
      title: 'New',
      body: 'Why',
    });
    expect(details).toMatchObject({ title: 'Draft: New', draft: true });
    expect(merge.description).toBe('Why');
    details = await gitlab.updatePullRequest(repo, merge.iid, { draft: false });
    expect(details).toMatchObject({ title: 'New', draft: false });
    details = await gitlab.updatePullRequest(repo, merge.iid, { draft: true, title: 'WIP: Again' });
    expect(details).toMatchObject({ title: 'Draft: Again', draft: true });
    const error = await failure(gitlab.updatePullRequest(repo, merge.iid, { title: ' ' }));
    expect(error.kind).toBe('validation');
    // Title, description and draft state in one write: never half-applied.
    const before = fake.requestsTo('PUT', /\/merge_requests\/\d+$/).length;
    await gitlab.updatePullRequest(repo, merge.iid, {
      title: 'All',
      body: 'At once',
      draft: false,
    });
    expect(fake.requestsTo('PUT', /\/merge_requests\/\d+$/).length - before).toBe(1);
  });

  it('answers validation when the branch already has an open merge request', async () => {
    fake.addMergeRequest(project, { sourceBranch: 'feature/x' });
    const error = await failure(
      provider().createPullRequest(repo, { title: 'Again', head: 'feature/x', base: 'main' }),
    );
    expect(error.kind).toBe('validation');
    expect(error.status).toBe(409);
  });

  it('lists commits oldest first', async () => {
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      commits: [
        { sha: '1'.repeat(40), message: 'one', authorName: 'Ada', date: '2026-12-01T00:00:00Z' },
        { sha: '2'.repeat(40), message: 'two', authorName: 'Ada', date: '2026-12-02T00:00:00Z' },
      ],
    });
    const commits = await provider().listPullRequestCommits(repo, merge.iid);
    expect(commits.map((commit) => commit.message)).toEqual(['one', 'two']);
    expect(commits[0]?.authorLogin).toBeNull();
  });
});

describe('merging a merge request', () => {
  async function refusal(promise: Promise<unknown>, reason: string): Promise<GitHostMergeRefusal> {
    const error = await failure(promise);
    if (!(error instanceof GitHostMergeRefusal)) throw error;
    expect(error.reason).toBe(reason);
    return error;
  }

  it('merges the expected head, squashing on request', async () => {
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      detailedMergeStatus: 'mergeable',
    });
    const merged = await provider().mergePullRequest(repo, merge.iid, {
      method: 'squash',
      expectedHeadSha: merge.sha,
      message: 'feat: widgets',
    });
    expect(merged.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(merge.state).toBe('merged');
    const put = fake.requests.find((request) => request.method === 'PUT');
    expect(put?.path).toBe('/api/v4/projects/acme%2Fplatform%2Fwidgets/merge_requests/1/merge');
    expect(put?.body).toEqual({
      sha: merge.sha,
      squash: true,
      squash_commit_message: 'feat: widgets',
    });
  });

  it('refuses a head that moved (409)', async () => {
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      detailedMergeStatus: 'mergeable',
    });
    const error = await refusal(
      provider().mergePullRequest(repo, merge.iid, {
        method: 'merge',
        expectedHeadSha: 'b'.repeat(40),
      }),
      'head_moved',
    );
    expect(error.status).toBe(409);
    expect(merge.state).toBe('opened');
  });

  it('refuses a merge request GitLab blocks (405)', async () => {
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      detailedMergeStatus: 'not_approved',
    });
    await refusal(
      provider().mergePullRequest(repo, merge.iid, { method: 'merge', expectedHeadSha: merge.sha }),
      'not_mergeable',
    );
  });

  it('refuses a method the project does not allow before writing', async () => {
    project.squashOption = 'never';
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      detailedMergeStatus: 'mergeable',
    });
    await refusal(
      provider().mergePullRequest(repo, merge.iid, {
        method: 'squash',
        expectedHeadSha: merge.sha,
      }),
      'method_not_allowed',
    );
    await refusal(
      provider().mergePullRequest(repo, merge.iid, {
        method: 'rebase',
        expectedHeadSha: merge.sha,
      }),
      'method_not_allowed',
    );
    expect(fake.requests.some((request) => request.method === 'PUT')).toBe(false);
  });

  it('reads the methods from the merge method and squash option', async () => {
    expect(await provider().readMergeMethods(repo)).toEqual(['squash', 'merge']);
    project.mergeMethod = 'ff';
    project.squashOption = 'always';
    expect(await provider().readMergeMethods(repo)).toEqual(['squash']);
    project.squashOption = 'never';
    expect(await provider().readMergeMethods(repo)).toEqual(['rebase']);
  });
});

describe('checks from the head pipeline', () => {
  function scenario() {
    const sha = 'c'.repeat(40);
    // A branch pipeline on the same commit, whose failing job must not show.
    const branchPipeline = fake.addPipeline(project, {
      sha,
      jobs: [{ name: 'test', status: 'failed' }],
    });
    const mergePipeline = fake.addPipeline(project, {
      sha,
      jobs: [
        { name: 'test', status: 'success', finishedAt: '2026-12-01T00:00:00Z' },
        { name: 'lint', status: 'failed', allowFailure: true },
        { name: 'deploy', status: 'manual' },
        { name: 'flaky', status: 'failed', retried: true },
        { name: 'flaky', status: 'running' },
      ],
      bridges: [{ name: 'downstream', status: 'pending' }],
    });
    fake.addStatus(project, {
      sha,
      name: 'external/scan',
      status: 'success',
      pipelineId: mergePipeline.id,
    });
    fake.addStatus(project, {
      sha,
      name: 'external/other',
      status: 'failed',
      pipelineId: branchPipeline.id,
    });
    const source = {
      kind: 'pipeline' as const,
      projectId: String(project.id),
      pipelineId: String(mergePipeline.id),
      sha,
    };
    return { source };
  }

  it('reads the pipeline statuses from GitLab 17.9', async () => {
    const { source } = scenario();
    const checks = await provider().listPullRequestChecks(repo, {
      number: 1,
      checksSource: source,
    });
    const byName = Object.fromEntries(
      (checks.checkRuns ?? []).map((run) => [run.name, [run.status, run.conclusion]]),
    );
    expect(byName).toEqual({
      test: ['completed', 'success'],
      lint: ['completed', 'neutral'],
      deploy: ['queued', null],
      flaky: ['in_progress', null],
      downstream: ['queued', null],
      'external/scan': ['completed', 'success'],
    });
    expect(checks.status).toEqual({ sha: source.sha, state: 'pending', statuses: [] });
    expect(fake.requests.at(-1)?.query.pipeline_id).toBe(source.pipelineId);
  });

  it('reads the jobs and trigger jobs before 17.9, without other statuses', async () => {
    fake.version = '17.8.1-ee';
    const { source } = scenario();
    const checks = await provider({ version: '17.8.1-ee' }).listPullRequestChecks(repo, {
      number: 1,
      checksSource: source,
    });
    expect((checks.checkRuns ?? []).map((run) => run.name).sort()).toEqual([
      'deploy',
      'downstream',
      'flaky',
      'lint',
      'test',
    ]);
    expect(fake.requestsTo('GET', /\/pipelines\/\d+\/bridges$/)).toHaveLength(1);
  });

  it('has no checks without a head pipeline', async () => {
    expect(
      await provider().listPullRequestChecks(repo, { number: 1, checksSource: { kind: 'none' } }),
    ).toEqual({ checkRuns: null, status: null });
  });

  it('lets the caller leave the part out', async () => {
    const { source } = scenario();
    const checks = await provider().listPullRequestChecks(
      repo,
      { number: 1, checksSource: source },
      { readPart: () => Promise.resolve(null) },
    );
    expect(checks.checkRuns).toBeNull();
  });
});

describe('reviews and review comments', () => {
  it('builds reviews from reviewers and approvals', async () => {
    fake.addUser({ username: 'bea' });
    fake.addUser({ username: 'cy' });
    fake.addUser({ username: 'dee' });
    const merge = fake.addMergeRequest(project, {
      sourceBranch: 'feature/x',
      reviewers: [
        { username: 'bea', state: 'requested_changes' },
        { username: 'cy', state: 'approved' },
        { username: 'ada', state: 'unreviewed' },
        { username: 'eve', state: 'something_new' },
      ],
      approvals: [
        { username: 'cy', approvedAt: '2026-12-02T00:00:00.000Z' },
        { username: 'dee', approvedAt: '2026-12-01T00:00:00.000Z' },
      ],
    });
    const reviews = await provider().listReviews(repo, merge.iid);
    expect(reviews.map((review) => [review.author, review.state, review.submittedAt])).toEqual([
      ['dee', 'approved', '2026-12-01T00:00:00.000Z'],
      ['cy', 'approved', '2026-12-02T00:00:00.000Z'],
      ['bea', 'changes_requested', null],
      ['ada', 'pending', null],
    ]);
    expect(reviews[0]?.url).toBe(`${fake.url}/acme/platform/widgets/-/merge_requests/${merge.iid}`);
  });

  it('lists the diff notes of unresolved discussions only', async () => {
    const merge = fake.addMergeRequest(project, { sourceBranch: 'feature/x' });
    fake.addDiscussion(merge, [{ body: 'open thread' }, { body: 'a reply' }]);
    fake.addDiscussion(merge, [{ body: 'resolved', resolved: true }]);
    fake.addDiscussion(
      merge,
      [{ body: 'general', type: null, position: null, resolvable: false }],
      true,
    );
    const comments = await provider().listReviewComments(repo, merge.iid);
    expect(comments.map((comment) => comment.body)).toEqual(['open thread', 'a reply']);
    expect(comments[1]?.inReplyToId).toBe(comments[0]?.id);
    expect(comments[0]).toMatchObject({
      path: 'src/a.ts',
      line: 3,
      side: 'right',
      commitSha: merge.sha,
    });
  });
});

describe('sandbox credentials', () => {
  it('issues a fresh deploy token for read access, expiring at the requested timestamp', async () => {
    const registered: string[] = [];
    const gitlab = provider({ registerSecret: (token) => registered.push(token) });
    const before = Date.now();
    const credential = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const token = project.deployTokens.at(-1);
    expect(token?.scopes).toEqual(['read_repository']);
    expect(credential.username).toBe(token?.username);
    expect(credential.username).toMatch(/^gitlab\+deploy-token-\d+$/);
    expect(credential.token).toMatch(/^gldt-/);
    expect(registered).toEqual([credential.token]);
    expect(credential.permissions).toEqual({ contents: 'read' });
    expect(credential.expiresAt.getTime() - before).toBeGreaterThanOrEqual(
      GITLAB_SANDBOX_TOKEN_LIFETIME_MS - 1000,
    );
    expect(credential.providerToken).toMatchObject({
      kind: 'deploy_token',
      projectId: String(project.id),
      tokenId: String(token?.id),
    });
    const providerExpiry = credential.providerToken?.expiresAt.getTime() ?? 0;
    expect(providerExpiry).toBe(credential.expiresAt.getTime());
    expect(token?.expiresAt).toBe(credential.expiresAt.toISOString());
    const second = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    expect(second.token).not.toBe(credential.token);
  });

  it('refuses anything but repository contents', async () => {
    expect(
      await kindOf(
        provider().issueRepositoryCredential({
          repository: repo,
          permissions: { contents: 'read', pullRequests: 'write' },
        }),
      ),
    ).toBe('validation');
  });

  it('refuses push without a verified confinement, before calling GitLab', async () => {
    const count = fake.requests.length;
    expect(
      await kindOf(
        provider().issueRepositoryCredential({
          repository: repo,
          permissions: { contents: 'write' },
        }),
      ),
    ).toBe('forbidden');
    expect(fake.requests.length).toBe(count);
  });

  it('issues a project access token to push on gitlab.com terms', async () => {
    const credential = await provider({
      pushConfinement: 'no_internal_visibility',
    }).issueRepositoryCredential({ repository: repo, permissions: { contents: 'write' } });
    const token = project.accessTokens.at(-1);
    expect(token).toMatchObject({ scopes: ['write_repository'], accessLevel: ACCESS.developer });
    expect(credential).toMatchObject({
      username: GITLAB_PROJECT_TOKEN_USERNAME,
      permissions: { contents: 'write' },
      rotated: false,
      providerToken: { kind: 'project_access_token', tokenId: String(token?.id) },
    });
    expect(credential.token).toBe(token?.token);
  });

  it('marks the bot External and reads it back under external_bot', async () => {
    const admin = fake.addUser({ username: 'root', isAdmin: true });
    project.members.set(admin.id, ACCESS.maintainer);
    maintainer = admin;
    grant = fake.grant(admin, ['api', 'admin_mode']);
    const credential = await provider({
      pushConfinement: 'external_bot',
    }).issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'write' },
    });
    const token = project.accessTokens.at(-1);
    expect(fake.findUser(token?.userId ?? 0)?.external).toBe(true);
    expect(fake.tokenWorks(credential.token)).toBe(true);
  });

  it('revokes the token and fails the request when the External flag does not stick', async () => {
    const admin = fake.addUser({ username: 'root', isAdmin: true });
    project.members.set(admin.id, ACCESS.maintainer);
    maintainer = admin;
    grant = fake.grant(admin, ['api', 'admin_mode']);
    fake.externalSticksOnBots = false;
    const error = await failure(
      provider({ pushConfinement: 'external_bot' }).issueRepositoryCredential({
        repository: repo,
        permissions: { contents: 'write' },
      }),
    );
    expect(error.kind).toBe('validation');
    expect(project.accessTokens.at(-1)?.revoked).toBe(true);
    expect(externalChecks).toBe(1);
  });

  it('fails the same way when the admin API refuses (no admin_mode)', async () => {
    const admin = fake.addUser({ username: 'root', isAdmin: true });
    project.members.set(admin.id, ACCESS.maintainer);
    maintainer = admin;
    grant = fake.grant(admin, ['api']);
    expect(
      await kindOf(
        provider({ pushConfinement: 'external_bot' }).issueRepositoryCredential({
          repository: repo,
          permissions: { contents: 'write' },
        }),
      ),
    ).toBe('validation');
    expect(project.accessTokens.at(-1)?.revoked).toBe(true);
  });

  it('reports GitLab refusing project access tokens as forbidden or validation', async () => {
    const gitlab = provider({ pushConfinement: 'no_internal_visibility' });
    const write = () =>
      gitlab.issueRepositoryCredential({ repository: repo, permissions: { contents: 'write' } });
    project.accessTokenPolicy = { status: 403, message: '403 Forbidden' };
    expect(await kindOf(write())).toBe('forbidden');
    project.accessTokenPolicy = { status: 400, message: 'Trial namespaces may have one token' };
    expect(await kindOf(write())).toBe('validation');
  });

  it('reports GitLab refusing an OAuth token on that endpoint as forbidden', async () => {
    fake.projectAccessTokensAcceptOAuth = false;
    expect(
      await kindOf(
        provider({ pushConfinement: 'no_internal_visibility' }).issueRepositoryCredential({
          repository: repo,
          permissions: { contents: 'write' },
        }),
      ),
    ).toBe('forbidden');
  });

  it('answers forbidden to a user who is not a Maintainer', async () => {
    project.members.set(maintainer.id, ACCESS.developer);
    expect(
      await kindOf(
        provider().issueRepositoryCredential({
          repository: repo,
          permissions: { contents: 'read' },
        }),
      ),
    ).toBe('forbidden');
  });

  it('rotates the session token, keeping its bot, and creates one when the rotation is refused', async () => {
    const gitlab = provider({ pushConfinement: 'no_internal_visibility' });
    const first = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'write' },
    });
    const previous = first.providerToken;
    if (previous === undefined) throw new Error('no provider token');
    const rotated = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'write' },
      rotate: previous,
    });
    expect(rotated.rotated).toBe(true);
    expect(fake.tokenWorks(first.token)).toBe(false);
    const tokens = project.accessTokens;
    expect(tokens.at(-1)?.userId).toBe(tokens.at(-2)?.userId);
    // Rotating the already rotated token again would revoke its family:
    // GitLab refuses, and a new token (a new bot) is created instead.
    const fresh = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'write' },
      rotate: previous,
    });
    expect(fresh.rotated).toBe(false);
    expect(fake.tokenWorks(fresh.token)).toBe(true);
    expect(project.accessTokens.at(-1)?.userId).not.toBe(tokens.at(-2)?.userId);
  });
});

describe('revocation', () => {
  it('settles a revocation GitLab confirms, and confirms a missing token with a lookup', async () => {
    const gitlab = provider();
    const credential = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const token = credential.providerToken;
    if (token === undefined) throw new Error('no provider token');
    expect(await gitlab.revokeRepositoryCredential(token)).toEqual({
      deleteStatus: 204,
      lookup: null,
    });
    expect(fake.tokenWorks(credential.token)).toBe(false);
    expect(await gitlab.revokeRepositoryCredential(token)).toEqual({
      deleteStatus: 404,
      lookup: 'absent',
    });
  });

  it('sees a revoked project access token as inactive', async () => {
    const gitlab = provider({ pushConfinement: 'no_internal_visibility' });
    const credential = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'write' },
    });
    const token = credential.providerToken;
    if (token === undefined) throw new Error('no provider token');
    fake.failNext({ method: 'DELETE', status: 404, body: { message: '404 Not Found' } });
    expect(await gitlab.revokeRepositoryCredential(token)).toEqual({
      deleteStatus: 404,
      lookup: 'active',
    });
    project.accessTokens.at(-1)!.revoked = true;
    fake.failNext({ method: 'DELETE', status: 404, body: { message: '404 Not Found' } });
    expect(await gitlab.revokeRepositoryCredential(token)).toEqual({
      deleteStatus: 404,
      lookup: 'inactive',
    });
  });

  it('keeps a 404 ambiguous when the user lost the project', async () => {
    const gitlab = provider();
    const credential = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const token = credential.providerToken;
    if (token === undefined) throw new Error('no provider token');
    project.members.delete(maintainer.id);
    expect(await gitlab.revokeRepositoryCredential(token)).toEqual({
      deleteStatus: 404,
      lookup: 'unknown',
    });
    expect(fake.tokenWorks(credential.token)).toBe(true);
  });

  it('reports an outage as no answer, without a lookup', async () => {
    fake.failNext({ method: 'DELETE', status: 503, times: 5 });
    expect(
      await provider().revokeRepositoryCredential({
        kind: 'deploy_token',
        projectId: String(project.id),
        tokenId: '1',
      }),
    ).toEqual({ deleteStatus: 503, lookup: null });
  });
});

describe('transport', () => {
  it('renews the grant once after a 401 and repeats the call', async () => {
    fake.advance(3 * HOUR);
    const found = await provider().getRepository(repo);
    expect(found.name).toBe('widgets');
    expect(renewals).toHaveLength(1);
  });

  it('answers rate_limited with GitLab retry time', async () => {
    fake.rateLimit.remaining = 0;
    fake.rateLimit.resetAt = Math.floor(fake.now() / 1000) + 120;
    const error = await failure(provider().getRepository(repo));
    expect(error.kind).toBe('rate_limited');
    expect(error.retryAt?.getTime()).toBeGreaterThan(Date.now() + 60_000);
  });

  it('retries a GET after a 5xx, and maps other failures', async () => {
    fake.failNext({ method: 'GET', status: 502 });
    expect((await provider().getRepository(repo)).name).toBe('widgets');
    fake.failNext({ method: 'GET', status: 410 });
    expect(await kindOf(provider().getRepository(repo))).toBe('not_found');
  });
});

describe('gitLabTokenExpiry', () => {
  it('takes the first midnight at least two hours away', () => {
    const at = (iso: string) => gitLabTokenExpiry(Date.parse(iso)).date;
    expect(at('2026-12-13T10:00:00Z')).toBe('2026-12-14');
    expect(at('2026-12-13T21:59:59Z')).toBe('2026-12-14');
    expect(at('2026-12-13T22:00:01Z')).toBe('2026-12-15');
    expect(at('2026-12-13T22:00:00Z')).toBe('2026-12-14');
    const expiry = gitLabTokenExpiry(Date.parse('2026-12-13T23:30:00Z')).expiresAt.getTime();
    expect(expiry - Date.parse('2026-12-13T23:30:00Z')).toBeLessThanOrEqual(DAY + 2 * HOUR);
  });
});

describe('GitLab secret formats', () => {
  it('redacts the tokens and secrets GitLab issues without having seen them', async () => {
    const registry = new ServerSecrets();
    for (const format of GITLAB_SECRET_FORMATS) registry.addFormat(format);
    const gitlab = provider({ pushConfinement: 'no_internal_visibility' });
    const read = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'read' },
    });
    const write = await gitlab.issueRepositoryCredential({
      repository: repo,
      permissions: { contents: 'write' },
    });
    const secret = fake.addApplication({ redirectUri: 'https://app.example/cb' }).secret;
    for (const value of [read.token, write.token, secret]) {
      expect(registry.redact(`password=${value}\n`)).toBe('password=[redacted]\n');
      expect(registry.redactPartialTail(`cut ${value.slice(0, 9)}`)).toBe('cut [redacted]');
    }
  });
});
