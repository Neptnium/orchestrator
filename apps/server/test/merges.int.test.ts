// Merging a session's pull request from the product, in the real server
// against the fake GitHub: the merge button (write access), merge requests
// (read access) and their decisions, and the agent's merge command under
// each value of the project's "Agent merges" setting.
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type CreatedShareLink,
  SHARE_LINK_REDEEM_PATH,
  shareLinksPath,
  type MergeApiError,
  type MergeOptions,
  type MergeRequest,
  type Me,
  type OrganizationRole,
  type Project,
  type RunnerMergeOutcome,
  type SessionDetail,
} from '@app/protocol';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth/password.js';
import { DATABASE, type Db } from '../src/db/database.js';
import { NotificationsService } from '../src/notifications/notifications.service.js';
import { expireMergeRequests } from '../src/pull-requests/merge-requests.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import type { RunningServer } from '../src/server.js';
import { FakeGitHub, type FakePullRequest, type FakeRepository } from './fake-github.js';
import {
  ApiClient,
  createTestDatabase,
  StubSandboxProvider,
  startTestServer,
  testConfig,
  waitFor,
} from './harness.js';
import { grantTestRepository } from './repository-grant-fixtures.js';

const WIDGETS_URL = 'https://github.example/acme/widgets.git';

describe('merging pull requests', () => {
  let fake: FakeGitHub;
  let widgets: FakeRepository;
  let database: Awaited<ReturnType<typeof createTestDatabase>>;
  let server: RunningServer;
  let sandboxes: StubSandboxProvider;
  let config: ReturnType<typeof testConfig>;
  let db: Db;
  let owner: ApiClient;
  let organizationId: string;
  let project: Project;
  let guest: { id: string; api: ApiClient };
  let approver: { id: string; api: ApiClient };

  async function account(role: OrganizationRole, name: string) {
    const id = randomUUID();
    const email = `${id}@example.test`;
    const password = 'sample merge test password';
    await db
      .insertInto('users')
      .values({
        id,
        email,
        password_hash: await hashPassword(password),
        current_organization_id: organizationId,
        display_name: name,
      })
      .execute();
    await db
      .insertInto('organization_members')
      .values({ organization_id: organizationId, user_id: id, role })
      .onConflict((conflict) =>
        conflict.columns(['organization_id', 'user_id']).doUpdateSet({ role }),
      )
      .execute();
    await db.deleteFrom('login_attempts').execute();
    const api = new ApiClient(server.url);
    expect((await api.login(email, password)).status).toBe(200);
    return { id, api };
  }

  /** A worker session whose branch has an open, mergeable pull request, linked. */
  async function withPullRequest(
    name: string,
    projectId = project.id,
  ): Promise<{
    session: SessionDetail;
    pull: FakePullRequest;
  }> {
    const session = await owner.json<SessionDetail>('POST', '/api/sessions', {
      name,
      projectId,
    });
    const branch = session.branch ?? '';
    fake.addBranch(widgets, branch);
    const pull = fake.addPullRequest(widgets, { head: branch, title: name });
    const linked = await owner.request('POST', `/api/sessions/${session.id}/pull-request`, {
      title: name,
    });
    expect(linked.status).toBe(200);
    return { session, pull };
  }

  async function setAgentMerges(merges: Record<string, unknown>): Promise<void> {
    const response = await owner.request('PATCH', `/api/projects/${project.id}`, {
      settings: { merges },
    });
    expect(response.status).toBe(200);
  }

  async function runnerMerge(
    session: SessionDetail,
    body: Record<string, unknown> = {},
  ): Promise<RunnerMergeOutcome> {
    const sandboxId = session.sandboxId ?? '';
    await waitFor(
      async () => {
        const detail = await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
        return detail.sandbox?.status === 'running' || detail.sandbox?.status === 'starting'
          ? true
          : undefined;
      },
      'sandbox start',
      30_000,
    );
    const response = await fetch(`${server.url}/api/runner/sessions/${session.id}/merge`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${sandboxes.tokenOf(sandboxId)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: randomUUID(), ...body }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as RunnerMergeOutcome;
  }

  async function audit(sessionId: string): Promise<{ action: string; outcome: string }[]> {
    return db
      .selectFrom('audit_events')
      .select(['action', 'outcome'])
      .where('target_id', '=', sessionId)
      .where('action', 'like', 'pull_request.merge%')
      .orderBy('occurred_at')
      .execute();
  }

  beforeAll(async () => {
    fake = await FakeGitHub.start({ webOrigin: 'https://github.example' });
    fake.addInstallation({ account: 'acme' });
    widgets = fake.addRepository({ owner: 'acme', name: 'widgets' });
    database = await createTestDatabase();
    config = testConfig(database.url, {
      ORCH_GITHUB_APP_ID: fake.appId,
      ORCH_GITHUB_APP_PRIVATE_KEY: fake.privateKeyPem.trim().replaceAll('\n', '\\n'),
      ORCH_GITHUB_API_URL: fake.url,
      ORCH_GITHUB_HOST: 'github.example',
      ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
      ORCH_PUSH_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
    });
    sandboxes = new StubSandboxProvider();
    server = await startTestServer(config, sandboxes);
    server.app.get(PullRequestSyncService).stop();
    db = server.app.get<Db>(DATABASE);
    owner = new ApiClient(server.url);
    await owner.login();
    await grantTestRepository(owner);
    organizationId = (await owner.json<Me>('GET', '/api/auth/me')).currentOrganization!.id;
    project = await owner.json<Project>('POST', '/api/projects', {
      name: 'Widgets',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
      visibility: 'public',
    });
    guest = await account('viewer', 'Guest reader');
    approver = await account('owner', 'Approver owner');
  });

  afterAll(async () => {
    await server.close();
    await database.drop();
    await rm(config.blob.dir, { recursive: true, force: true });
    await fake.close();
  });

  it('lets a person with write access merge the head they saw, with the method they chose', async () => {
    const { session, pull } = await withPullRequest('owner merges');
    const options = await owner.json<MergeOptions>(
      'GET',
      `/api/sessions/${session.id}/pull-request/merge`,
    );
    expect(options).toEqual({
      canMerge: true,
      methods: ['squash', 'merge', 'rebase'],
      defaultMethod: 'squash',
      approvals: {
        required: 0,
        current: null,
        headSha: null,
        unproven: 0,
        authorUnknown: false,
        changesRequested: false,
        sources: [],
      },
    });
    const merged = await owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
      method: 'rebase',
      expectedHeadSha: pull.head.sha,
      pullRequestNumber: pull.number,
    });
    expect(merged.status).toBe(200);
    expect(await merged.json()).toMatchObject({ merged: true });
    expect(pull.merged).toBe(true);
    expect(fake.requestsTo('PUT', /\/merge$/).at(-1)?.body).toMatchObject({
      sha: pull.head.sha,
      merge_method: 'rebase',
    });
    expect(await audit(session.id)).toEqual([{ action: 'pull_request.merge', outcome: 'success' }]);
  });

  it('refuses a stale head, checks that did not pass and a method the repository forbids', async () => {
    const { session, pull } = await withPullRequest('refusals');
    const merge = (body: Record<string, unknown>) =>
      owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
        pullRequestNumber: pull.number,
        ...body,
      });

    const stale = await merge({ method: 'squash', expectedHeadSha: 'a'.repeat(40) });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as MergeApiError).code).toBe('head_moved');

    fake.addCheckRun(widgets, pull.head.sha, { name: 'ci', status: 'in_progress' });
    const running = await merge({ method: 'squash', expectedHeadSha: pull.head.sha });
    expect(running.status).toBe(409);
    expect(((await running.json()) as MergeApiError).code).toBe('checks_not_passed');
    widgets.checkRuns = [];

    widgets.mergeMethods = { squash: false, merge: true, rebase: true };
    try {
      const forbidden = await merge({ method: 'squash', expectedHeadSha: pull.head.sha });
      expect(forbidden.status).toBe(422);
      expect(((await forbidden.json()) as MergeApiError).code).toBe('method_not_allowed');
    } finally {
      delete widgets.mergeMethods;
    }
    expect(pull.merged).toBe(false);
    expect((await audit(session.id)).map(({ outcome }) => outcome)).toEqual([
      'denied',
      'denied',
      'denied',
    ]);
  });

  it('lets a guest request a merge that an approver merges, and notifies the approver', async () => {
    const { session, pull } = await withPullRequest('guest asks');
    const options = await guest.api.json<MergeOptions>(
      'GET',
      `/api/sessions/${session.id}/pull-request/merge`,
    );
    expect(options.canMerge).toBe(false);

    const refused = await guest.api.request(
      'POST',
      `/api/sessions/${session.id}/pull-request/merge`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    expect(refused.status).toBe(403);
    expect(pull.merged).toBe(false);

    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
        note: 'Ready from my side.',
      },
    );
    expect(request).toMatchObject({
      origin: 'person',
      requesterName: 'Guest reader',
      state: 'pending',
      headSha: pull.head.sha,
      note: 'Ready from my side.',
    });
    // Asking again for the same head returns the same card.
    const again = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    expect(again.id).toBe(request.id);

    const detail = await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`);
    expect(detail.mergeRequests?.map(({ id }) => id)).toEqual([request.id]);
    const notified = await db
      .selectFrom('notifications')
      .select('user_id')
      .where('type', '=', 'merge_requested')
      .where('dedupe_key', '=', request.id)
      .execute();
    expect(notified.map(({ user_id }) => user_id)).toContain(approver.id);
    expect(notified.map(({ user_id }) => user_id)).not.toContain(guest.id);

    // The guest cannot decide; the approver merges with another method.
    const guestDecision = await guest.api.request(
      'POST',
      `/api/sessions/${session.id}/merge-requests/${request.id}`,
      { decision: 'approve' },
    );
    expect(guestDecision.status).toBe(403);
    const approved = await approver.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests/${request.id}`,
      { decision: 'approve', method: 'merge' },
    );
    expect(approved).toMatchObject({ state: 'merged', deciderName: 'Approver owner' });
    expect(pull.merged).toBe(true);
    expect(fake.requestsTo('PUT', /\/merge$/).at(-1)?.body).toMatchObject({
      merge_method: 'merge',
    });
    const closed = await approver.api.request(
      'POST',
      `/api/sessions/${session.id}/merge-requests/${request.id}`,
      { decision: 'decline', reason: 'Too late' },
    );
    expect(closed.status).toBe(409);
    // The guest's direct merge was refused by the route's role check, before the service.
    expect((await audit(session.id)).map(({ action }) => action)).toEqual([
      'pull_request.merge_request',
      'pull_request.merge',
      'pull_request.merge_decide',
    ]);
  });

  it('keeps one pending request per head: asking again, whoever asks, notifies nobody again', async () => {
    const { session, pull } = await withPullRequest('one request per head');
    const other = await account('viewer', 'Second guest');
    const ask = (api: ApiClient) =>
      api.json<MergeRequest>('POST', `/api/sessions/${session.id}/merge-requests`, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
      });
    const notifications = async () =>
      (
        await db
          .selectFrom('notifications')
          .select('user_id')
          .where('type', '=', 'merge_requested')
          .where('session_id', '=', session.id)
          .execute()
      ).length;
    const first = await ask(guest.api);
    const sent = await notifications();
    expect(sent).toBeGreaterThan(0);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect((await ask(other.api)).id).toBe(first.id);
      expect((await ask(guest.api)).id).toBe(first.id);
    }
    expect(await notifications()).toBe(sent);
    const rows = await db
      .selectFrom('pull_request_merge_requests')
      .select('id')
      .where('session_id', '=', session.id)
      .execute();
    expect(rows).toHaveLength(1);
  });

  it('refuses merge requests from share link visitors and anonymous callers', async () => {
    const hidden = await owner.json<Project>('POST', '/api/projects', {
      name: 'Hidden widgets',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
      visibility: 'private',
    });
    const { session, pull } = await withPullRequest('shared by link', hidden.id);
    const visitor = await account('member', 'Link visitor');
    const body = {
      method: 'squash',
      expectedHeadSha: pull.head.sha,
      pullRequestNumber: pull.number,
    };
    const path = `/api/sessions/${session.id}/merge-requests`;
    expect((await visitor.api.request('POST', path, body)).status).toBe(404);

    const link = await owner.json<CreatedShareLink>(
      'POST',
      shareLinksPath({ kind: 'session', resourceId: session.id }),
      { role: 'watch', scope: 'instance', expiresInHours: null },
    );
    const redeemed = await visitor.api.request('POST', SHARE_LINK_REDEEM_PATH, {
      token: link.token,
    });
    expect(redeemed.status).toBe(200);
    // The link lets the visitor read the session, not ask for its merge.
    expect((await visitor.api.request('GET', `/api/sessions/${session.id}`)).status).toBe(200);
    expect((await visitor.api.request('POST', path, body)).status).toBe(404);
    expect((await new ApiClient(server.url).request('POST', path, body)).status).toBe(401);
    expect(
      await db
        .selectFrom('pull_request_merge_requests')
        .select('id')
        .where('session_id', '=', session.id)
        .execute(),
    ).toEqual([]);
  });

  it('declines with a reason, and expires a request whose head moved', async () => {
    const { session, pull } = await withPullRequest('declined');
    const ask = () =>
      guest.api.json<MergeRequest>('POST', `/api/sessions/${session.id}/merge-requests`, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
      });
    const first = await ask();
    const declined = await owner.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests/${first.id}`,
      { decision: 'decline', reason: 'Wait for the docs.' },
    );
    expect(declined).toMatchObject({ state: 'declined', message: 'Wait for the docs.' });

    const second = await ask();
    expect(second.id).not.toBe(first.id);
    // New commits: the approval finds another head and the request expires.
    pull.head.sha = randomBytes(20).toString('hex');
    const expired = await owner.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests/${second.id}`,
      { decision: 'approve' },
    );
    expect(expired.state).toBe('expired');
    expect(pull.merged).toBe(false);
  });

  it("answers the agent's merge by the project's setting", async () => {
    const { session, pull } = await withPullRequest('agent merges');

    // off (the default): refused, audited.
    const off = await runnerMerge(session);
    expect(off).toMatchObject({ outcome: 'refused', code: 'agent_merges_off' });

    // ask: a pending card for a person, the same one on a retry.
    await setAgentMerges({ agentMerges: 'ask' });
    const id = randomUUID();
    const asked = await runnerMerge(session, { id });
    expect(asked).toMatchObject({ outcome: 'pending', code: null });
    expect((await runnerMerge(session, { id })).requestId).toBe(asked.requestId);
    const card = (
      await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`)
    ).mergeRequests?.find((request) => request.id === asked.requestId);
    expect(card).toMatchObject({ origin: 'agent', requesterName: null, state: 'pending' });
    await owner.json('POST', `/api/sessions/${session.id}/merge-requests/${asked.requestId}`, {
      decision: 'decline',
      reason: 'A person merges this one.',
    });

    // auto, with an approved review required (the default): refused until one approves.
    await setAgentMerges({ agentMerges: 'auto' });
    const unreviewed = await runnerMerge(session, { expectedHeadSha: pull.head.sha });
    expect(unreviewed).toMatchObject({ outcome: 'refused', code: 'review_required' });
    expect(pull.merged).toBe(false);
    fake.addReview(pull, { user: 'octocat', state: 'APPROVED' });
    const merged = await runnerMerge(session, { expectedHeadSha: pull.head.sha });
    expect(merged).toMatchObject({ outcome: 'merged', code: null });
    expect(pull.merged).toBe(true);

    const actors = await db
      .selectFrom('audit_events')
      .select(['outcome', 'actor_kind'])
      .where('target_id', '=', session.id)
      .where('action', '=', 'pull_request.merge')
      .orderBy('occurred_at')
      .execute();
    expect(actors).toEqual([
      { outcome: 'denied', actor_kind: 'runner' },
      { outcome: 'denied', actor_kind: 'runner' },
      { outcome: 'success', actor_kind: 'runner' },
    ]);
  });

  it('merges for the agent without a review when the project does not require one', async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: false });
    const { session, pull } = await withPullRequest('agent merges unreviewed');
    const merged = await runnerMerge(session, { method: 'merge' });
    expect(merged.outcome).toBe('merged');
    expect(pull.merged).toBe(true);
    await setAgentMerges({ agentMerges: 'off', requireApprovedReview: true });
  });

  it('requires, for the agent, an approval of the head it merges', async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: true });
    try {
      const { session, pull } = await withPullRequest('stale approval');
      // Approved at an older commit; the head moved since.
      fake.addReview(pull, { user: 'octocat', state: 'APPROVED', commitId: 'a'.repeat(40) });
      const stale = await runnerMerge(session);
      expect(stale).toMatchObject({ outcome: 'refused', code: 'review_required' });
      expect(pull.merged).toBe(false);
      fake.addReview(pull, { user: 'octocat', state: 'APPROVED', commitId: pull.head.sha });
      expect((await runnerMerge(session)).outcome).toBe('merged');
    } finally {
      await setAgentMerges({ agentMerges: 'off' });
    }
  });

  it("applies the organization's review policy to the agent's merges", async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: false });
    const { session, pull } = await withPullRequest('policy holds the agent');
    const policy = `/api/organizations/${organizationId}/policies`;
    await owner.json('PUT', policy, { requirePullRequestReview: true });
    try {
      const refused = await runnerMerge(session);
      expect(refused).toMatchObject({ outcome: 'refused', code: 'review_required' });
      expect(refused.message).toContain('requires pull request review');
      expect(pull.merged).toBe(false);
    } finally {
      await owner.json('PUT', policy, { requirePullRequestReview: false });
      await setAgentMerges({ agentMerges: 'off', requireApprovedReview: true });
    }
  });

  it('merges only the pull request the person saw, for a direct merge and a request', async () => {
    const { session, pull } = await withPullRequest('pull request identity');
    const wrong = await owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
      method: 'squash',
      expectedHeadSha: pull.head.sha,
      pullRequestNumber: pull.number + 1000,
    });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as MergeApiError).code).toBe('pull_request_changed');

    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    // The session is relinked to another pull request of the same head.
    fake.addBranch(widgets, 'release');
    const other = fake.addPullRequest(widgets, { head: session.branch ?? '', base: 'release' });
    expect(other.head.sha).toBe(pull.head.sha);
    await db
      .updateTable('pull_requests')
      .set({ number: other.number })
      .where('session_id', '=', session.id)
      .execute();
    const decided = await owner.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests/${request.id}`,
      { decision: 'approve' },
    );
    expect(decided.state).toBe('expired');
    expect(pull.merged).toBe(false);
    expect(other.merged).toBe(false);
  });

  it('holds a decline while an approval merges, and records the merge', async () => {
    const { session, pull } = await withPullRequest('approval races decline');
    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    let release: () => void = () => undefined;
    fake.failNext({
      method: 'PUT',
      path: /\/merge$/,
      waitFor: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const path = `/api/sessions/${session.id}/merge-requests/${request.id}`;
    // Earlier tests merged through the same fake: wait for this approval's own PUT.
    const before = fake.requestsTo('PUT', /\/merge$/).length;
    const approving = owner.json<MergeRequest>('POST', path, { decision: 'approve' });
    await waitFor(
      () => (fake.requestsTo('PUT', /\/merge$/).length > before ? true : undefined),
      'merge in flight',
    );
    const decline = await approver.api.request('POST', path, {
      decision: 'decline',
      reason: 'Too late',
    });
    expect(decline.status).toBe(409);
    release();
    expect((await approving).state).toBe('merged');
    expect(pull.merged).toBe(true);
  });

  it('audits a refused request, and keeps the agent key of a request it shared', async () => {
    await setAgentMerges({ agentMerges: 'ask' });
    try {
      const { session, pull } = await withPullRequest('audit and keys');
      const stale = await guest.api.request('POST', `/api/sessions/${session.id}/merge-requests`, {
        method: 'squash',
        expectedHeadSha: 'b'.repeat(40),
        pullRequestNumber: pull.number,
      });
      expect(stale.status).toBe(409);
      expect(await audit(session.id)).toEqual([
        { action: 'pull_request.merge_request', outcome: 'denied' },
      ]);

      const person = await guest.api.json<MergeRequest>(
        'POST',
        `/api/sessions/${session.id}/merge-requests`,
        { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
      );
      const key = randomUUID();
      const shared = await runnerMerge(session, { id: key });
      expect(shared).toMatchObject({ outcome: 'pending', requestId: person.id });
      await owner.json('POST', `/api/sessions/${session.id}/merge-requests/${person.id}`, {
        decision: 'decline',
        reason: 'Not now',
      });
      const retried = await runnerMerge(session, { id: key });
      expect(retried).toMatchObject({ outcome: 'refused', requestId: person.id });
      const rows = await db
        .selectFrom('pull_request_merge_requests')
        .select('id')
        .where('session_id', '=', session.id)
        .execute();
      expect(rows).toHaveLength(1);
    } finally {
      await setAgentMerges({ agentMerges: 'off' });
    }
  });

  /** A built-in review run of a pull request, completed with a verdict. */
  async function builtInReview(
    sessionId: string,
    pull: FakePullRequest,
    verdict: 'approved' | 'changes_requested',
    minutesAgo: number,
  ): Promise<string> {
    const id = randomUUID();
    const ended = new Date(Date.now() - minutesAgo * 60_000);
    await db
      .insertInto('review_runs')
      .values({
        id,
        session_id: sessionId,
        pull_request_number: pull.number,
        pull_request_title: pull.title,
        head_commit: pull.head.sha,
        agent: JSON.stringify({ driver: 'fake' }),
        trigger: 'manual',
        status: 'completed',
        verdict,
        summary: verdict,
        delivered_at: null,
        started_at: ended,
        ended_at: ended,
        archived_at: null,
        effects_at: ended,
      })
      .execute();
    return id;
  }

  it('reads the built-in verdicts from their runs, not the pull request copy', async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: true });
    try {
      const { session, pull } = await withPullRequest('built-in rerun');
      const approval = await builtInReview(session.id, pull, 'approved', 2);
      await builtInReview(session.id, pull, 'changes_requested', 1);
      // The copy has not caught up with the rerun yet: it holds the approval only.
      await db
        .updateTable('pull_requests')
        .set({
          reviews: JSON.stringify([
            {
              id: approval,
              source: 'built_in',
              author: 'Fake',
              state: 'approved',
              summary: '',
              commitSha: pull.head.sha,
              submittedAt: new Date(Date.now() - 120_000).toISOString(),
              url: null,
            },
          ]),
        })
        .where('session_id', '=', session.id)
        .execute();
      const refused = await runnerMerge(session);
      expect(refused).toMatchObject({ outcome: 'refused', code: 'review_required' });
      expect(pull.merged).toBe(false);
    } finally {
      await setAgentMerges({ agentMerges: 'off' });
    }
  });

  it('keys a pending request by pull request and head, and settles only that one', async () => {
    const { session, pull } = await withPullRequest('request keyed by number');
    const first = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    // Relinked to another pull request of the same head.
    fake.addBranch(widgets, 'release-2');
    const other = fake.addPullRequest(widgets, { head: session.branch ?? '', base: 'release-2' });
    await db
      .updateTable('pull_requests')
      .set({ number: other.number })
      .where('session_id', '=', session.id)
      .execute();
    const stale = await guest.api.request('POST', `/api/sessions/${session.id}/merge-requests`, {
      method: 'squash',
      expectedHeadSha: pull.head.sha,
      pullRequestNumber: pull.number,
    });
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as MergeApiError).code).toBe('pull_request_changed');
    // A direct merge of the other pull request does not mark the first card merged.
    const merged = await owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
      method: 'squash',
      expectedHeadSha: other.head.sha,
      pullRequestNumber: other.number,
    });
    expect(merged.status).toBe(200);
    const card = (
      await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`)
    ).mergeRequests?.find(({ id }) => id === first.id);
    expect(card?.state).toBe('expired');
  });

  it('expires a request whose pull request closed while an approval held it', async () => {
    const { session, pull } = await withPullRequest('closed during approval');
    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    let release: () => void = () => undefined;
    fake.failNext({
      method: 'PUT',
      path: /\/merge$/,
      status: 405,
      body: { message: 'Pull Request is not mergeable' },
      waitFor: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const before = fake.requestsTo('PUT', /\/merge$/).length;
    const path = `/api/sessions/${session.id}/merge-requests/${request.id}`;
    const approving = owner.request('POST', path, { decision: 'approve' });
    await waitFor(
      () => (fake.requestsTo('PUT', /\/merge$/).length > before ? true : undefined),
      'merge in flight',
    );
    // The sync stores the closed pull request; the claimed request is skipped.
    await db
      .updateTable('pull_requests')
      .set({ host_state: 'closed', state: 'closed' })
      .where('session_id', '=', session.id)
      .execute();
    expect(
      await db
        .transaction()
        .execute((tx) =>
          expireMergeRequests(
            tx,
            session.id,
            { headSha: pull.head.sha, state: 'closed', number: pull.number },
            server.app.get(NotificationsService),
            [],
          ),
        ),
    ).toBe(false);
    release();
    expect((await approving).status).toBe(409);
    const card = (
      await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`)
    ).mergeRequests?.find(({ id }) => id === request.id);
    expect(card?.state).toBe('expired');
    const unread = await db
      .selectFrom('notifications')
      .select('user_id')
      .where('type', '=', 'merge_requested')
      .where('dedupe_key', '=', request.id)
      .where('read_at', 'is', null)
      .execute();
    expect(unread).toEqual([]);
  });

  it('settles requests after a merge in the sync lock order, without deadlock', async () => {
    const { session, pull } = await withPullRequest('lock order');
    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    // A sync in progress: it holds the pull request row, then expires requests.
    const sync = new pg.Client({ connectionString: database.url });
    await sync.connect();
    try {
      await sync.query('begin');
      await sync.query('select 1 from pull_requests where session_id = $1 for update', [
        session.id,
      ]);
      const merging = owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
      });
      await waitFor(async () => {
        const { rows } = await sync.query<{ waiting: string }>(
          `select count(*) as waiting from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`,
        );
        return Number(rows[0]?.waiting) > 0 ? true : undefined;
      }, 'merge waiting for the pull request row');
      await sync.query(`update pull_request_merge_requests set message = 'sync' where id = $1`, [
        request.id,
      ]);
      await sync.query('commit');
      expect((await merging).status).toBe(200);
    } finally {
      await sync.end();
    }
    expect(pull.merged).toBe(true);
  });

  it('answers a replayed auto merge with its own outcome', async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: false });
    try {
      const { session } = await withPullRequest('auto replay');
      const key = randomUUID();
      const first = await runnerMerge(session, { id: key });
      expect(first.outcome).toBe('merged');
      const replay = await runnerMerge(session, { id: key });
      expect(replay).toEqual(first);
    } finally {
      await setAgentMerges({ agentMerges: 'off', requireApprovedReview: true });
    }
  });

  /** Replaces the organization policy (a full replacement, like the policies page). */
  async function setPolicy(policy: Record<string, unknown>): Promise<Response> {
    return owner.request('PUT', `/api/organizations/${organizationId}/policies`, policy);
  }

  /** A team of the organization, granted on the project. */
  async function grantedTeam(name: string): Promise<string> {
    const team = await db
      .insertInto('teams')
      .values({ organization_id: organizationId, name })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('project_team_grants')
      .values({ project_id: project.id, organization_id: organizationId, team_id: team.id })
      .execute();
    return team.id;
  }

  async function directMerge(session: SessionDetail, pull: FakePullRequest): Promise<Response> {
    return owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
      method: 'squash',
      expectedHeadSha: pull.head.sha,
      pullRequestNumber: pull.number,
    });
  }

  it("requires the policy's approvals to merge: distinct reviewers of the latest commit", async () => {
    expect((await setPolicy({ approvalsToMerge: 2 })).status).toBe(200);
    try {
      const { session, pull } = await withPullRequest('two approvals');
      const options = () =>
        owner.json<MergeOptions>('GET', `/api/sessions/${session.id}/pull-request/merge`);
      expect((await options()).approvals).toMatchObject({ required: 2, current: 0 });
      const none = await directMerge(session, pull);
      expect(none.status).toBe(409);
      expect(((await none.json()) as MergeApiError).code).toBe('approvals_missing');

      // One reviewer twice, one on an older commit, and the author of the last push.
      fake.addCommit(pull, { message: 'fix', authorLogin: 'pusher', sha: pull.head.sha });
      fake.addReview(pull, { user: 'alice', state: 'APPROVED', commitId: pull.head.sha });
      fake.addReview(pull, { user: 'alice', state: 'APPROVED', commitId: pull.head.sha });
      fake.addReview(pull, { user: 'bob', state: 'APPROVED', commitId: 'a'.repeat(40) });
      fake.addReview(pull, { user: 'pusher', state: 'APPROVED', commitId: pull.head.sha });
      expect((await options()).approvals).toMatchObject({ required: 2, current: 1 });
      const one = await directMerge(session, pull);
      expect(one.status).toBe(409);
      expect(((await one.json()) as MergeApiError).message).toContain('it has 1');

      fake.addReview(pull, { user: 'carol', state: 'APPROVED', commitId: pull.head.sha });
      expect((await directMerge(session, pull)).status).toBe(200);
      expect(pull.merged).toBe(true);
    } finally {
      await setPolicy({});
    }
  });

  it('lets a team granted on the project tighten, and a project never loosen', async () => {
    const red = await grantedTeam('Red team');
    try {
      expect(
        (await setPolicy({ approvalsToMerge: 0, teamApprovalsToMerge: { [red]: 1 } })).status,
      ).toBe(200);
      const { session, pull } = await withPullRequest('team tightens');
      const options = await owner.json<MergeOptions>(
        'GET',
        `/api/sessions/${session.id}/pull-request/merge`,
      );
      expect(options.approvals?.required).toBe(1);
      expect(options.approvals?.sources).toContainEqual({
        scope: 'team',
        name: 'Red team',
        approvals: 1,
      });
      const refused = await directMerge(session, pull);
      expect(((await refused.json()) as MergeApiError).message).toContain('team Red team');

      // The project asks for fewer than the organization: the organization's number holds.
      await setPolicy({ approvalsToMerge: 2 });
      await owner.request('PATCH', `/api/projects/${project.id}`, {
        settings: { merges: { approvalsToMerge: 1 } },
      });
      const stricter = await owner.json<MergeOptions>(
        'GET',
        `/api/sessions/${session.id}/pull-request/merge`,
      );
      expect(stricter.approvals?.required).toBe(2);
    } finally {
      await owner.request('PATCH', `/api/projects/${project.id}`, {
        settings: { merges: { approvalsToMerge: 0 } },
      });
      await setPolicy({});
      await db.deleteFrom('teams').where('id', '=', red).execute();
    }
  });

  it('refuses an unknown team on save, and drops a deleted one', async () => {
    const unknown = await setPolicy({ teamApprovalsToMerge: { [randomUUID()]: 1 } });
    expect(unknown.status).toBe(400);
    // Teams belong to an organization: the instance defaults cannot name one.
    const instance = await owner.request('PUT', '/api/settings/policy-defaults', {
      teamApprovalsToMerge: { [randomUUID()]: 1 },
    });
    expect(instance.status).toBe(400);
    const gone = await grantedTeam('Gone team');
    expect((await setPolicy({ teamApprovalsToMerge: { [gone]: 3 } })).status).toBe(200);
    await db.deleteFrom('teams').where('id', '=', gone).execute();
    // Saving the stored policy again (a deleted team's key) succeeds and drops the key.
    const saved = await setPolicy({ teamApprovalsToMerge: { [gone]: 3 }, approvalsToMerge: 0 });
    expect(saved.status).toBe(200);
    expect(((await saved.json()) as { policy: Record<string, unknown> }).policy).not.toHaveProperty(
      'teamApprovalsToMerge',
    );
    await setPolicy({});
  });

  it("refuses the agent's auto merge below the policy's approvals", async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: false });
    await setPolicy({ approvalsToMerge: 1 });
    try {
      const { session, pull } = await withPullRequest('agent below the count');
      const refused = await runnerMerge(session);
      expect(refused).toMatchObject({ outcome: 'refused', code: 'approvals_missing' });
      expect(pull.merged).toBe(false);
      fake.addReview(pull, { user: 'dave', state: 'APPROVED', commitId: pull.head.sha });
      expect((await runnerMerge(session)).outcome).toBe('merged');
    } finally {
      await setPolicy({});
      await setAgentMerges({ agentMerges: 'off', requireApprovedReview: true });
    }
  });

  it('enforces a project requirement raised while the merge waited on the host', async () => {
    const { session, pull } = await withPullRequest('raised while waiting');
    let release: () => void = () => undefined;
    fake.failNext({
      method: 'GET',
      path: /\/check-runs$/,
      waitFor: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const before = fake.requestsTo('GET', /\/check-runs$/).length;
    const merging = directMerge(session, pull);
    try {
      await waitFor(
        () => (fake.requestsTo('GET', /\/check-runs$/).length > before ? true : undefined),
        'checks read in flight',
      );
      await owner.request('PATCH', `/api/projects/${project.id}`, {
        settings: { merges: { approvalsToMerge: 1 } },
      });
      release();
      const answer = await merging;
      expect(answer.status).toBe(409);
      expect(((await answer.json()) as MergeApiError).code).toBe('approvals_missing');
      expect(pull.merged).toBe(false);
    } finally {
      release();
      await owner.request('PATCH', `/api/projects/${project.id}`, {
        settings: { merges: { approvalsToMerge: 0 } },
      });
    }
  });

  it('does not name the teams of a private project to a share link visitor', async () => {
    const hidden = await owner.json<Project>('POST', '/api/projects', {
      name: 'Hidden approvals',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
      visibility: 'private',
    });
    const secret = await db
      .insertInto('teams')
      .values({ organization_id: organizationId, name: 'Secret team' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('project_team_grants')
      .values({ project_id: hidden.id, organization_id: organizationId, team_id: secret.id })
      .execute();
    await setPolicy({ teamApprovalsToMerge: { [secret.id]: 2 } });
    try {
      const { session } = await withPullRequest('hidden teams', hidden.id);
      const visitor = await account('member', 'Approvals visitor');
      const link = await owner.json<CreatedShareLink>(
        'POST',
        shareLinksPath({ kind: 'session', resourceId: session.id }),
        { role: 'watch', scope: 'instance', expiresInHours: null },
      );
      expect(
        (await visitor.api.request('POST', SHARE_LINK_REDEEM_PATH, { token: link.token })).status,
      ).toBe(200);
      const path = `/api/sessions/${session.id}/pull-request/merge`;
      const seen = await visitor.api.json<MergeOptions>('GET', path);
      expect(seen.approvals?.required).toBe(2);
      expect(seen.approvals?.sources).toEqual([{ scope: 'team', name: null, approvals: 2 }]);
      // A member of the project still sees the name.
      const owned = await owner.json<MergeOptions>('GET', path);
      expect(owned.approvals?.sources).toEqual([
        { scope: 'team', name: 'Secret team', approvals: 2 },
      ]);
    } finally {
      await setPolicy({});
      await db.deleteFrom('teams').where('id', '=', secret.id).execute();
    }
  });

  it('identifies the author of the exact head, even when the commit list stops before it', async () => {
    const { session, pull } = await withPullRequest('long pull request');
    // The list (capped by GitHub at 250) ends on another commit than the head.
    fake.addCommit(pull, { message: 'early', authorLogin: 'early-author' });
    widgets.commitAuthors = new Map([[pull.head.sha, 'head-author']]);
    await setPolicy({ approvalsToMerge: 1 });
    try {
      fake.addReview(pull, { user: 'head-author', state: 'APPROVED', commitId: pull.head.sha });
      const self = await directMerge(session, pull);
      expect(self.status).toBe(409);
      expect(((await self.json()) as MergeApiError).code).toBe('approvals_missing');
      fake.addReview(pull, { user: 'early-author', state: 'APPROVED', commitId: pull.head.sha });
      expect((await directMerge(session, pull)).status).toBe(200);
    } finally {
      delete widgets.commitAuthors;
      await setPolicy({});
    }
  });

  it('counts no host approval when the author of the head is unknown, and says so', async () => {
    await setAgentMerges({ agentMerges: 'auto', requireApprovedReview: false });
    await setPolicy({ approvalsToMerge: 1 });
    const { session, pull } = await withPullRequest('unknown head author');
    // GitHub links no account to the head commit's author.
    widgets.commitAuthors = new Map([[pull.head.sha, null]]);
    try {
      fake.addReview(pull, { user: 'erin', state: 'APPROVED', commitId: pull.head.sha });
      const options = await owner.json<MergeOptions>(
        'GET',
        `/api/sessions/${session.id}/pull-request/merge`,
      );
      expect(options.approvals).toMatchObject({ required: 1, current: 0, authorUnknown: true });
      const refused = await runnerMerge(session);
      expect(refused).toMatchObject({ outcome: 'refused', code: 'approvals_missing' });
      expect(refused.message).toContain('author of the latest commit is unknown');
      expect(pull.merged).toBe(false);
    } finally {
      delete widgets.commitAuthors;
      await setPolicy({});
      await setAgentMerges({ agentMerges: 'off', requireApprovedReview: true });
    }
  });

  it('names project teams only to people who can read the project', async () => {
    const hidden = await owner.json<Project>('POST', '/api/projects', {
      name: 'Private teams',
      repoUrl: WIDGETS_URL,
      defaultBranch: 'main',
      visibility: 'private',
    });
    const policyTeam = await db
      .insertInto('teams')
      .values({ organization_id: organizationId, name: 'Private team' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await db
      .insertInto('project_team_grants')
      .values({ project_id: hidden.id, organization_id: organizationId, team_id: policyTeam.id })
      .execute();
    await setPolicy({ teamApprovalsToMerge: { [policyTeam.id]: 2 } });
    const { session, pull } = await withPullRequest('session-only teams', hidden.id);
    // Two people who reach only this session, through teams granted on it.
    const sessionTeam = async (name: string, access: 'watch' | 'write') => {
      const person = await account('member', `${name} person`);
      const granted = await db
        .insertInto('teams')
        .values({ organization_id: organizationId, name })
        .returning('id')
        .executeTakeFirstOrThrow();
      await db
        .insertInto('team_members')
        .values({ team_id: granted.id, organization_id: organizationId, user_id: person.id })
        .execute();
      await db
        .insertInto('session_team_grants')
        .values({ session_id: session.id, team_id: granted.id, access })
        .execute();
      return { person, team: granted.id };
    };
    const watcher = await sessionTeam('Session watchers', 'watch');
    const writer = await sessionTeam('Session writers', 'write');
    try {
      const path = `/api/sessions/${session.id}/pull-request/merge`;
      const seen = await watcher.person.api.json<MergeOptions>('GET', path);
      expect(seen.approvals?.sources).toEqual([{ scope: 'team', name: null, approvals: 2 }]);
      const refused = await writer.person.api.request('POST', path, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
      });
      expect(refused.status).toBe(409);
      const message = ((await refused.json()) as MergeApiError).message;
      expect(message).not.toContain('Private team');
      expect(message).toContain('set by a team policy');
      const owned = await owner.json<MergeOptions>('GET', path);
      expect(owned.approvals?.sources[0]?.name).toBe('Private team');
    } finally {
      await setPolicy({});
      await db
        .deleteFrom('teams')
        .where('id', 'in', [policyTeam.id, watcher.team, writer.team])
        .execute();
    }
  });

  /** The requester's notifications about a request, by type. */
  async function requesterNotifications(userId: string, requestId: string) {
    return db
      .selectFrom('notifications')
      .select(['type', 'title', 'description'])
      .where('user_id', '=', userId)
      .where('dedupe_key', '=', requestId)
      .where('type', 'in', ['merge_request_declined', 'merge_request_merged'])
      .execute();
  }

  it('tells the person who asked that the merge was declined, with the reason, or merged', async () => {
    const { session, pull } = await withPullRequest('requester hears back');
    const ask = () =>
      guest.api.json<MergeRequest>('POST', `/api/sessions/${session.id}/merge-requests`, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
      });
    const declined = await ask();
    await approver.api.json('POST', `/api/sessions/${session.id}/merge-requests/${declined.id}`, {
      decision: 'decline',
      reason: 'Wait for the e2e run.',
    });
    expect(await requesterNotifications(guest.id, declined.id)).toEqual([
      {
        type: 'merge_request_declined',
        title: `Merge request declined for PR #${String(pull.number)}`,
        description: 'Approver owner declined it: Wait for the e2e run.',
      },
    ]);

    const approved = await ask();
    await approver.api.json('POST', `/api/sessions/${session.id}/merge-requests/${approved.id}`, {
      decision: 'approve',
    });
    expect(pull.merged).toBe(true);
    expect(await requesterNotifications(guest.id, approved.id)).toEqual([
      {
        type: 'merge_request_merged',
        title: `PR #${String(pull.number)} merged`,
        description: 'Approver owner approved your merge request.',
      },
    ]);
  });

  it('tells the person who asked when the sync sees the merge of their head first', async () => {
    const { session, pull } = await withPullRequest('sync sees the merge first');
    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    // A webhook stores the merged pull request before the merge settles it.
    const notified: string[] = [];
    await db
      .transaction()
      .execute((tx) =>
        expireMergeRequests(
          tx,
          session.id,
          { headSha: pull.head.sha, state: 'merged', number: pull.number },
          server.app.get(NotificationsService),
          notified,
        ),
      );
    expect(notified).toEqual([guest.id]);
    const card = (
      await owner.json<SessionDetail>('GET', `/api/sessions/${session.id}`)
    ).mergeRequests?.find(({ id }) => id === request.id);
    expect(card?.state).toBe('merged');
    expect(await requesterNotifications(guest.id, request.id)).toEqual([
      {
        type: 'merge_request_merged',
        title: `PR #${String(pull.number)} merged`,
        description: 'Your merge request was merged.',
      },
    ]);
    // The merge's own settlement then finds nothing pending: no second notice.
    const merged = await owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
      method: 'squash',
      expectedHeadSha: pull.head.sha,
      pullRequestNumber: pull.number,
    });
    expect(merged.status).toBe(200);
    expect(await requesterNotifications(guest.id, request.id)).toHaveLength(1);
  });

  /**
   * Runs a decision while a sync holds the session, as the sync does first,
   * then takes the pull request and the request rows as the sync does next.
   * A decision that locks in another order deadlocks or times out here.
   */
  async function decideDuringSync(
    sessionId: string,
    requestId: string,
    decide: () => Promise<Response>,
  ): Promise<Response> {
    const sync = new pg.Client({ connectionString: database.url });
    await sync.connect();
    try {
      await sync.query('begin');
      await sync.query(`set local lock_timeout = '3s'`);
      await sync.query('select 1 from sessions where id = $1 for update', [sessionId]);
      const deciding = decide();
      await waitFor(async () => {
        const { rows } = await sync.query<{ waiting: string }>(
          `select count(*) as waiting from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'`,
        );
        return Number(rows[0]?.waiting) > 0 ? true : undefined;
      }, 'the decision waiting for a lock');
      await sync.query('select 1 from pull_requests where session_id = $1 for update', [sessionId]);
      await sync.query(`update pull_request_merge_requests set message = 'sync' where id = $1`, [
        requestId,
      ]);
      await sync.query('commit');
      return await deciding;
    } finally {
      await sync.end();
    }
  }

  it('declines in the sync lock order: the session first', async () => {
    const { session, pull } = await withPullRequest('decline lock order');
    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    const declined = await decideDuringSync(session.id, request.id, () =>
      approver.api.request('POST', `/api/sessions/${session.id}/merge-requests/${request.id}`, {
        decision: 'decline',
        reason: 'Not yet.',
      }),
    );
    expect(declined.status).toBe(200);
    expect(await requesterNotifications(guest.id, request.id)).toHaveLength(1);
  });

  it("settles a person's request after a direct merge in the sync lock order", async () => {
    const { session, pull } = await withPullRequest('merge lock order');
    const request = await guest.api.json<MergeRequest>(
      'POST',
      `/api/sessions/${session.id}/merge-requests`,
      { method: 'squash', expectedHeadSha: pull.head.sha, pullRequestNumber: pull.number },
    );
    const merged = await decideDuringSync(session.id, request.id, () =>
      owner.request('POST', `/api/sessions/${session.id}/pull-request/merge`, {
        method: 'squash',
        expectedHeadSha: pull.head.sha,
        pullRequestNumber: pull.number,
      }),
    );
    expect(merged.status).toBe(200);
    expect(pull.merged).toBe(true);
    expect(await requesterNotifications(guest.id, request.id)).toHaveLength(1);
  });

  it("does not notify anyone of a decision on the agent's request", async () => {
    await setAgentMerges({ agentMerges: 'ask' });
    try {
      const { session } = await withPullRequest('agent hears nothing');
      const asked = await runnerMerge(session);
      await owner.json('POST', `/api/sessions/${session.id}/merge-requests/${asked.requestId}`, {
        decision: 'decline',
        reason: 'Not this one.',
      });
      const sent = await db
        .selectFrom('notifications')
        .select('user_id')
        .where('dedupe_key', '=', asked.requestId ?? '')
        .where('type', 'in', ['merge_request_declined', 'merge_request_merged'])
        .execute();
      expect(sent).toEqual([]);
    } finally {
      await setAgentMerges({ agentMerges: 'off' });
    }
  });
});
