// The pull request sync against the fake GitLab, on real Postgres: a worker
// session's merge request is found by its branch, read through the GitLab
// connection, and stored with the checks of its head pipeline only, its
// reviews (a reviewer's "requested changes" counts, dated when first seen)
// and its mergeability.
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Automation,
  AutomationRunPageSchema,
  AutomationSchema,
  type PullRequestDetail,
  type SessionDetail,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EventLogService } from '../src/events/event-log.service.js';
import { JobsService } from '../src/jobs/jobs.service.js';
import type { PullRequestRow } from '../src/pull-requests/pull-request-tables.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import { PullRequestsService } from '../src/pull-requests/pull-requests.service.js';
import { ACCESS, FakeGitLab, type FakeProject } from './fake-gitlab.js';
import { grantTestRepository } from './repository-grant-fixtures.js';
import { connectGitLab } from './gitlab-harness.js';
import { waitFor } from './harness.js';
import {
  createProject,
  createSession,
  type SettingsTestServer,
  startSettingsServer,
  stopSettingsServer,
} from './settings-harness.js';

const KEY = randomBytes(32).toString('base64');

let test: SettingsTestServer;
let fake: FakeGitLab;
let project: FakeProject;
let worker: SessionDetail;
/** Event automations of the worker's project, on GitLab and on GitHub only. */
let onGitLab: Automation;
let onGitHub: Automation;
let projectId: string;
let mergeRequest: ReturnType<FakeGitLab['addMergeRequest']>;
let connectionId: string;

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY });
  test.server.app.get(PullRequestSyncService).stop();
  fake = await FakeGitLab.start();
  // A GitLab's pages are https; the fake serves them at its own host and port.
  fake.webOrigin = `https://${fake.host}`;
  const svc = fake.addUser({ username: 'svc' });
  for (const name of ['bea', 'cy']) fake.addUser({ username: name });
  project = fake.addProject({ path: 'acme/widgets', members: [[svc, ACCESS.maintainer]] });
  connectionId = (await connectGitLab(test, fake, svc)).connection.id;
  const created = await createProject(test.api, {
    repoUrl: 'https://example.com/acme/widgets.git',
  });
  projectId = created.id;
  const listen = async (name: string, providers: string[]) =>
    AutomationSchema.parse(
      await test.api.json(
        'POST',
        `/api/projects/${created.id}/automations`,
        {
          name,
          prompt: 'Merge request {{pullRequest.number}}: {{event.kind}}',
          agent: { driver: 'fake' },
          event: {
            events: [
              'pull_request.opened',
              'pull_request.review_requested',
              'pull_request.changes_requested',
              'ci.passed',
            ],
            providers,
            maxRunsPerHour: 20,
          },
        },
        [201],
      ),
    );
  onGitLab = await listen('On GitLab', ['gitlab']);
  onGitHub = await listen('On GitHub', ['github']);
  worker = await startWorker();
  expect(worker.branch).not.toBeNull();
});

/**
 * Creates the worker session and points it at the fake.
 *
 * @remarks
 * The API takes public repository URLs only, and the fake is on a loopback
 * address: the session row is pointed at it directly, and a row the
 * dispatcher may already have made for the old URL is dropped.
 */
async function startWorker(): Promise<SessionDetail> {
  const session = await createSession(test.api, { projectId });
  await test.db
    .updateTable('sessions')
    .set({ repo_url: `https://${fake.host}/acme/widgets.git` })
    .where('id', '=', session.id)
    .execute();
  await test.db.deleteFrom('pull_requests').where('session_id', '=', session.id).execute();
  return session;
}

/** Waits until every event delivery and run launch settled, twice in a row. */
async function settleEvents(): Promise<void> {
  let quiet = 0;
  await waitFor(async () => {
    const { rows } = await sql<{ count: number }>`
      select count(*)::int as count from pgboss.job
      where name in ('automation.event', 'automation.launch')
        and state in ('created', 'retry', 'active')
    `.execute(test.db);
    quiet = rows[0]?.count === 0 ? quiet + 1 : 0;
    if (quiet >= 2) return true;
    await sleep(100);
    return undefined;
  }, 'event deliveries to settle');
}

/** The runs events started, of one automation. */
async function eventRuns(automation: Automation) {
  return AutomationRunPageSchema.parse(
    await test.api.json('GET', `/api/automations/${automation.id}/runs`),
  ).runs.filter((run) => run.trigger === 'event');
}

afterAll(async () => {
  await stopSettingsServer(test);
  await fake.close();
});

function rowOf(): Promise<PullRequestRow | undefined> {
  return test.db
    .selectFrom('pull_requests')
    .selectAll()
    .where('session_id', '=', worker.id)
    .executeTakeFirst();
}

/** Runs one sync of the worker's pull request through the dispatcher and its job. */
async function syncNow(): Promise<PullRequestRow> {
  const jobs = test.server.app.get(JobsService);
  const idle = async () =>
    (await jobs.hasPending(test.db, 'pull_request.sync', worker.id)) ? undefined : true;
  await waitFor(idle, 'the sync job to end');
  const before = await rowOf();
  if (before !== undefined) {
    await test.server.app.get(PullRequestsService).requestSync(test.db, [worker.id]);
  }
  await test.server.app.get(PullRequestSyncService).tick();
  const row = await waitFor(async () => {
    const current = await rowOf();
    if (current === undefined) return undefined;
    const reference = before?.updated_at ?? current.created_at;
    return current.updated_at.getTime() === reference.getTime() ? undefined : current;
  }, 'the sync to store its result');
  await waitFor(idle, 'the sync job to end');
  return (await rowOf()) ?? row;
}

describe('the pull request sync on GitLab', () => {
  it('follows the merge request of the session branch through the GitLab connection', async () => {
    const empty = await syncNow();
    expect(empty).toMatchObject({
      host: 'gitlab',
      repo_owner: 'acme',
      repo_name: 'widgets',
      number: null,
      sync_error: null,
    });

    const branch = worker.branch ?? '';
    const head = fake.addBranch(project, branch);
    const mergeSha = 'e'.repeat(40);
    // A branch pipeline on the same commit, whose failing job is not the merge request's.
    fake.addPipeline(project, { sha: head, jobs: [{ name: 'test', status: 'failed' }] });
    const pipeline = fake.addPipeline(project, {
      sha: mergeSha,
      jobs: [
        { name: 'test', status: 'success', finishedAt: '2026-12-13T00:00:00.000Z' },
        { name: 'lint', status: 'failed', allowFailure: true },
      ],
    });
    const merge = (mergeRequest = fake.addMergeRequest(project, {
      sourceBranch: branch,
      title: 'feat: widgets',
      author: 'svc',
      headPipelineId: pipeline.id,
      detailedMergeStatus: 'requested_changes',
      reviewers: [
        { username: 'bea', state: 'requested_changes' },
        { username: 'cy', state: 'approved' },
      ],
      approvals: [{ username: 'cy', approvedAt: '2026-12-12T10:00:00.000Z' }],
    }));

    const row = await syncNow();
    expect(row).toMatchObject({
      host: 'gitlab',
      number: merge.iid,
      link_origin: 'detected',
      host_state: 'open',
      sync_error: null,
    });
    const detail = await test.api.json<PullRequestDetail>(
      'GET',
      `/api/sessions/${worker.id}/pull-request`,
    );
    expect(detail).toMatchObject({
      host: 'gitlab',
      repository: { owner: 'acme', name: 'widgets' },
      number: merge.iid,
      url: `https://${fake.host}/acme/widgets/-/merge_requests/${merge.iid}`,
      head: { ref: branch, sha: head },
      base: { ref: 'main', sha: merge.startSha },
      additions: null,
      deletions: null,
      mergeability: { hostState: 'blocked' },
      reviews: { state: 'changes_requested' },
    });
    // Only the head pipeline's jobs: the branch pipeline's failure is not there.
    expect(detail.checks.items.map((check) => [check.name, check.state])).toEqual([
      ['lint', 'skipped'],
      ['test', 'passing'],
    ]);
    expect(detail.checks.state).toBe('passing');
    const requested = detail.reviews.items.find((review) => review.author === 'bea');
    expect(requested).toMatchObject({ source: 'host', state: 'changes_requested' });
    expect(requested?.submittedAt).not.toBeNull();
    const approved = detail.reviews.items.find((review) => review.author === 'cy');
    expect(approved?.submittedAt).toBe('2026-12-12T10:00:00.000Z');

    // The next reading keeps the time the review was first seen.
    merge.title = 'feat: widgets, take two';
    await syncNow();
    const again = await test.api.json<PullRequestDetail>(
      'GET',
      `/api/sessions/${worker.id}/pull-request`,
    );
    expect(again.title).toBe('feat: widgets, take two');
    expect(again.reviews.items.find((review) => review.author === 'bea')?.submittedAt).toBe(
      requested?.submittedAt,
    );
  });

  it('starts the GitLab event automations once per event of the merge request', async () => {
    await settleEvents();
    const runs = eventRuns;
    const started = await runs(onGitLab);
    expect(started.map((run) => run.event?.kind).sort()).toEqual([
      'ci.passed',
      'pull_request.changes_requested',
      'pull_request.opened',
      'pull_request.review_requested',
    ]);
    for (const run of started) {
      expect(run.event).toMatchObject({
        provider: 'gitlab',
        branch: worker.branch,
        session: { id: worker.id },
      });
    }
    expect(
      started.find((run) => run.event?.kind === 'pull_request.changes_requested')?.event,
    ).toMatchObject({ review: { author: 'bea' } });
    expect(await runs(onGitHub)).toEqual([]);
  });

  it('names a request for changes per project: a replaced session does not repeat it, a new one does', async () => {
    const requests = async () =>
      (await eventRuns(onGitLab))
        .filter((run) => run.event?.kind === 'pull_request.changes_requested')
        .map((run) => run.event?.id ?? '')
        .sort();
    const first = await requests();
    expect(first).toHaveLength(1);
    expect(first[0]).toMatch(/#1$/);

    // The worker is deleted; a new one gets its branch and finds the merge
    // request, with the same request for changes outstanding.
    const branch = worker.branch;
    const ended = worker.id;
    await test.db.transaction().execute(async (tx) => {
      await test.server.app.get(EventLogService).appendServerEvent(tx, ended, {
        type: 'session.stopped',
        payload: { reason: 'user' },
      });
    });
    expect((await test.api.request('DELETE', `/api/sessions/${ended}`)).status).toBe(204);
    worker = await startWorker();
    expect(worker.branch).toBe(branch);
    await syncNow();
    await settleEvents();
    expect(await requests()).toEqual(first);
    expect(await eventRuns(onGitLab)).toHaveLength(4);

    // The reviewer approves, then requests changes again: a new request.
    mergeRequest.reviewers = [
      { username: 'bea', state: 'approved' },
      { username: 'cy', state: 'approved' },
    ];
    await syncNow();
    mergeRequest.reviewers = [
      { username: 'bea', state: 'requested_changes' },
      { username: 'cy', state: 'approved' },
    ];
    await syncNow();
    await syncNow();
    await settleEvents();
    const again = await requests();
    expect(again).toHaveLength(2);
    expect(again[1]).toMatch(/#2$/);
    expect(again[1]?.replace(/#2$/, '')).toBe(first[0]?.replace(/#1$/, ''));
  });

  it('keeps review states while automations rest, and after a reviewer is removed', async () => {
    const requests = async () =>
      (await eventRuns(onGitLab))
        .filter((run) => run.event?.kind === 'pull_request.changes_requested')
        .map((run) => run.event?.id ?? '')
        .sort();
    const pause = async (enabled: boolean) => {
      for (const automation of [onGitLab, onGitHub]) {
        await test.api.json('PATCH', `/api/automations/${automation.id}`, { enabled });
      }
    };
    expect(await requests()).toHaveLength(2);

    // No automation listens while the reviewer approves; one listens again
    // when they request changes again: a new request.
    await pause(false);
    mergeRequest.reviewers = [
      { username: 'bea', state: 'approved' },
      { username: 'cy', state: 'approved' },
    ];
    await syncNow();
    await pause(true);
    mergeRequest.reviewers = [
      { username: 'bea', state: 'requested_changes' },
      { username: 'cy', state: 'approved' },
    ];
    await syncNow();
    await settleEvents();
    expect((await requests()).at(-1)).toMatch(/#3$/);

    // The reviewer is removed, then asked again and requests changes.
    mergeRequest.reviewers = [{ username: 'cy', state: 'approved' }];
    await syncNow();
    mergeRequest.reviewers = [
      { username: 'bea', state: 'requested_changes' },
      { username: 'cy', state: 'approved' },
    ];
    await syncNow();
    await settleEvents();
    const all = await requests();
    expect(all).toHaveLength(4);
    expect(all.at(-1)).toMatch(/#4$/);
  });

  it('backs off when the URL grant does not cover the canonical repository', async () => {
    const urlPath = 'acme/legacy-widgets';
    fake.addProjectAlias(urlPath, project);
    const blanket = await test.db
      .selectFrom('repository_grants')
      .select('id')
      .where('connection_id', '=', connectionId)
      .where('pattern', '=', '*')
      .executeTakeFirstOrThrow();
    await test.api.json(
      'DELETE',
      `/api/instance/repository-grants/${blanket.id}`,
      undefined,
      [204],
    );
    await grantTestRepository(test.api, connectionId, urlPath);

    worker = await createSession(test.api, { projectId: worker.projectId });
    await test.db
      .updateTable('sessions')
      .set({ repo_url: `https://${fake.host}/${urlPath}.git` })
      .where('id', '=', worker.id)
      .execute();
    const denied = await syncNow();
    expect(denied).toMatchObject({
      sync_error_kind: 'unsupported',
      number: null,
      sync_failures: 1,
    });
    const aliasLookups = () => fake.requestsTo('GET', /\/projects\/acme%2Flegacy-widgets$/i).length;
    expect(aliasLookups()).toBe(1);

    const sync = test.server.app.get(PullRequestSyncService);
    await sync.tick();
    const jobs = test.server.app.get(JobsService);
    await waitFor(
      async () =>
        !(await jobs.hasPending(test.db, 'pull_request.sync', worker.id)) ? true : undefined,
      'the dispatcher to finish',
    );
    expect(aliasLookups()).toBe(1);
    expect((await rowOf())?.next_sync_at).toEqual(denied.next_sync_at);
  });
});
