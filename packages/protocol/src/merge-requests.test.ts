import { describe, expect, it } from 'vitest';
import {
  checkRunState,
  combineCheckStates,
  CHANGE_REQUEST_TERMS,
  changeRequestTerms,
  GENERIC_CHANGE_REQUEST_TERMS,
  gitLabChecksSource,
  gitLabCheckSource,
  gitLabJobCheckRun,
  gitLabMergeability,
  gitLabMergeRequestState,
  gitLabReviewState,
  mergeabilityOf,
  mergeReadiness,
  PullRequestChecksSourceSchema,
  type ReviewDecisionInput,
  reviewStateOf,
} from './index.js';

/**
 * The board's check state of a GitLab job.
 *
 * @param status - The job's status.
 * @param allowFailure - The job's `allow_failure`.
 * @returns What the board shows.
 */
function jobState(status: string, allowFailure = false) {
  const run = gitLabJobCheckRun(status, allowFailure);
  return checkRunState(run.status, run.conclusion);
}

describe('GitLab jobs as checks', () => {
  it('pass, fail or wait as on GitLab', () => {
    expect(jobState('success')).toBe('passing');
    expect(jobState('failed')).toBe('failing');
    expect(jobState('canceled')).toBe('failing');
    expect(jobState('skipped')).toBe('skipped');
    for (const waiting of [
      'created',
      'pending',
      'waiting_for_resource',
      'preparing',
      'scheduled',
      'waiting_for_callback',
      'running',
      'canceling',
    ]) {
      expect(jobState(waiting), waiting).toBe('pending');
    }
  });

  it('let a job that may fail neither fail nor hold the merge request', () => {
    expect(jobState('failed', true)).toBe('skipped');
    expect(jobState('manual', true)).toBe('skipped');
    expect(combineCheckStates([jobState('success'), jobState('failed', true)])).toBe('passing');
  });

  it('hold the merge request on a blocking manual job', () => {
    expect(jobState('manual', false)).toBe('pending');
  });

  it('never read an unknown status as a success', () => {
    expect(gitLabJobCheckRun('brand_new', false)).toEqual({
      status: 'completed',
      conclusion: 'unknown',
    });
    expect(jobState('brand_new', true)).toBe('failing');
  });
});

describe('GitLab merge request states', () => {
  it('map to the pull request states', () => {
    expect(gitLabMergeRequestState('opened')).toBe('open');
    expect(gitLabMergeRequestState('merged')).toBe('merged');
    expect(gitLabMergeRequestState('closed')).toBe('closed');
    expect(gitLabMergeRequestState('locked')).toBe('open');
    expect(gitLabMergeRequestState('something_new')).toBe('open');
  });
});

describe('GitLab mergeability', () => {
  const read = (detailedMergeStatus: string | null, hasConflicts = false) =>
    gitLabMergeability({ detailedMergeStatus, hasConflicts });

  it('waits while GitLab computes it, even with a stale conflict flag', () => {
    for (const status of ['unchecked', 'checking', 'preparing', 'approvals_syncing']) {
      expect(read(status, true), status).toEqual({ mergeable: null, state: 'unknown' });
    }
    expect(read(null)).toEqual({ mergeable: null, state: 'unknown' });
    expect(read('not_open')).toEqual({ mergeable: null, state: 'unknown' });
  });

  it('reads conflicts, rebases, drafts and pipelines', () => {
    expect(read('conflict')).toEqual({ mergeable: false, state: 'conflicting' });
    expect(read('not_approved', true)).toEqual({ mergeable: false, state: 'conflicting' });
    expect(read('mergeable')).toEqual({ mergeable: true, state: 'clean' });
    expect(read('need_rebase')).toEqual({ mergeable: true, state: 'behind' });
    expect(read('draft_status')).toEqual({ mergeable: true, state: 'draft' });
    expect(read('ci_must_pass')).toEqual({ mergeable: true, state: 'unstable' });
    expect(read('ci_still_running')).toEqual({ mergeable: true, state: 'unstable' });
  });

  it('reads every other status, a future one included, as a rule of the project', () => {
    for (const status of [
      'not_approved',
      'requested_changes',
      'discussions_not_resolved',
      'merge_request_blocked',
      'status_checks_must_pass',
      'security_policy_violations',
      'a_status_from_a_later_gitlab',
    ]) {
      expect(read(status), status).toEqual({ mergeable: true, state: 'blocked' });
    }
  });

  it('gives the merge row of the board', () => {
    const host = read('need_rebase');
    const pr = {
      state: 'open' as const,
      checks: 'passing' as const,
      review: 'approved' as const,
      mergeable: mergeabilityOf(host),
    };
    expect(mergeReadiness(pr, host.state).reason).toBe('behind');
    const conflict = read('conflict');
    expect(
      mergeReadiness({ ...pr, mergeable: mergeabilityOf(conflict) }, conflict.state),
    ).toMatchObject({ state: 'blocked', reason: 'conflicts' });
  });
});

describe('GitLab reviewers and approvals', () => {
  it('map to review states', () => {
    expect(gitLabReviewState('approved')).toBe('approved');
    expect(gitLabReviewState('requested_changes')).toBe('changes_requested');
    expect(gitLabReviewState('reviewed')).toBe('commented');
    expect(gitLabReviewState('unapproved')).toBe('dismissed');
    expect(gitLabReviewState('unreviewed')).toBe('pending');
    expect(gitLabReviewState('review_started')).toBe('pending');
    expect(gitLabReviewState('something_new')).toBeNull();
  });

  it('decide the review state like the reviews of GitHub', () => {
    const head = 'a'.repeat(40);
    const review = (author: string, state: string, at: string): ReviewDecisionInput => ({
      id: `reviewer:${author}`,
      source: 'host',
      author,
      state: gitLabReviewState(state) ?? 'pending',
      commitSha: null,
      submittedAt: at,
    });
    const approved = [review('alice', 'approved', '2026-12-12T20:00:00.000Z')];
    expect(reviewStateOf(approved, { headCommit: head, required: true })).toBe('approved');
    const blocked = [...approved, review('bob', 'requested_changes', '2026-12-12T20:05:00.000Z')];
    expect(reviewStateOf(blocked, { headCommit: head, required: true })).toBe('changes_requested');
    const withdrawn = [review('alice', 'unapproved', '2026-12-12T20:10:00.000Z')];
    expect(reviewStateOf(withdrawn, { headCommit: head, required: true })).toBe('required');
  });
});

describe('the words of each provider', () => {
  it('call it a merge request on GitLab', () => {
    expect(CHANGE_REQUEST_TERMS.github).toEqual({
      noun: 'pull request',
      abbreviation: 'PR',
      numberPrefix: '#',
    });
    expect(CHANGE_REQUEST_TERMS.gitlab).toEqual({
      noun: 'merge request',
      abbreviation: 'MR',
      numberPrefix: '!',
    });
  });

  it('fall back to generic words for a provider this client does not know', () => {
    expect(changeRequestTerms('gitlab')).toBe(CHANGE_REQUEST_TERMS.gitlab);
    expect(changeRequestTerms('bitbucket')).toBe(GENERIC_CHANGE_REQUEST_TERMS);
    expect(GENERIC_CHANGE_REQUEST_TERMS.noun).toBe('change request');
  });
});

describe('where GitLab checks are read', () => {
  it('scope commit statuses to the head pipeline from 17.9, else read its jobs', () => {
    expect(gitLabCheckSource('17.9.0')).toBe('pipeline_statuses');
    expect(gitLabCheckSource('17.10.3-ee')).toBe('pipeline_statuses');
    expect(gitLabCheckSource('18.0.0-pre')).toBe('pipeline_statuses');
    expect(gitLabCheckSource('17.8.7-ee')).toBe('pipeline_jobs');
    expect(gitLabCheckSource('16.11.0')).toBe('pipeline_jobs');
    expect(gitLabCheckSource(null)).toBe('pipeline_jobs');
    expect(gitLabCheckSource('unknown')).toBe('pipeline_jobs');
  });
});

describe('the checks source of a merge request', () => {
  it('is the head pipeline, on its own commit, merged results included', () => {
    const mergeCommit = 'c'.repeat(40);
    const source = gitLabChecksSource({ id: 4242, project_id: 17, sha: mergeCommit });
    expect(source).toEqual({
      kind: 'pipeline',
      projectId: '17',
      pipelineId: '4242',
      sha: mergeCommit,
    });
    expect(PullRequestChecksSourceSchema.parse(source)).toEqual(source);
    expect(gitLabChecksSource(null)).toEqual({ kind: 'none' });
  });

  it('parses the three kinds and refuses an incomplete pipeline', () => {
    const sha = 'a'.repeat(40);
    expect(PullRequestChecksSourceSchema.parse({ kind: 'commit', sha })).toEqual({
      kind: 'commit',
      sha,
    });
    expect(PullRequestChecksSourceSchema.parse({ kind: 'none' })).toEqual({ kind: 'none' });
    expect(PullRequestChecksSourceSchema.safeParse({ kind: 'pipeline', sha }).success).toBe(false);
    expect(
      PullRequestChecksSourceSchema.safeParse({
        kind: 'pipeline',
        projectId: 'x',
        pipelineId: '1',
        sha,
      }).success,
    ).toBe(false);
    expect(PullRequestChecksSourceSchema.safeParse({ kind: 'commit', sha: 'main' }).success).toBe(
      false,
    );
  });
});
