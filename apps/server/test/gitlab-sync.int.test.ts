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
import { JobsService } from '../src/jobs/jobs.service.js';
import type { PullRequestRow } from '../src/pull-requests/pull-request-tables.js';
import { PullRequestSyncService } from '../src/pull-requests/pull-request-sync.service.js';
import { PullRequestsService } from '../src/pull-requests/pull-requests.service.js';
import { ACCESS, FakeGitLab, type FakeProject } from './fake-gitlab.js';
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

beforeAll(async () => {
  test = await startSettingsServer({ ORCH_ENVIRONMENT_KEY: KEY });
  fake = await FakeGitLab.start();
  // A GitLab's pages are https; the fake serves them at its own host and port.
  fake.webOrigin = `https://${fake.host}`;
  const svc = fake.addUser({ username: 'svc' });
  for (const name of ['bea', 'cy']) fake.addUser({ username: name });
  project = fake.addProject({ path: 'acme/widgets', members: [[svc, ACCESS.maintainer]] });
  await connectGitLab(test, fake, svc);
  const created = await createProject(test.api, {
    repoUrl: 'https://example.com/acme/widgets.git',
  });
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
  worker = await createSession(test.api, { projectId: created.id });
  expect(worker.branch).not.toBeNull();
  // The API takes public repository URLs only, and the fake is on a loopback
  // address: the session row is pointed at it directly, and a row the
  // dispatcher may already have made for the old URL is dropped.
  await test.db
    .updateTable('sessions')
    .set({ repo_url: `https://${fake.host}/acme/widgets.git` })
    .where('id', '=', worker.id)
    .execute();
  await test.db.deleteFrom('pull_requests').where('session_id', '=', worker.id).execute();
});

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
    const merge = fake.addMergeRequest(project, {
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
    });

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
    // Every delivery and launch the readings above queued, settled twice in a row.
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
    const runs = async (automation: Automation) =>
      AutomationRunPageSchema.parse(
        await test.api.json('GET', `/api/automations/${automation.id}/runs`),
      ).runs.filter((run) => run.trigger === 'event');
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
});
