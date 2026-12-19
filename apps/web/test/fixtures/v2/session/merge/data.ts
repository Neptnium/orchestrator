import {
  MergeOptionsSchema,
  MergeRequestSchema,
  SessionDetailSchema,
  type MergeOptions,
  type MergeRequest,
  type SessionDetail,
} from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../../shared/ids.ts';
import { infoSession, pullRequestVariants } from '../panels/info/data.ts';

/*
 * Merging a pull request from the app: the merge control's options and the
 * merge request cards of the timeline, on copies of the Info panel's
 * speed-trap session and its approved PR #95.
 */

/** Session whose timeline shows merge request cards (a copy of the Info session). */
export const MERGE_SESSION_ID = fixtureId(2, 351);

/** PR #95, ready to merge: checks pass, approved, clean. */
export const mergeablePullRequest = pullRequestVariants.approved;

/** What the merge control offers, per viewer. */
export const MERGE_ACCESS = [
  'writer',
  'reader',
  'squash-only',
  'needs-approvals',
  'enough-approvals',
] as const;

/** A viewer of the merge control, see {@link MERGE_ACCESS}. */
export type MergeAccess = (typeof MERGE_ACCESS)[number];

/** `GET /api/sessions/:id/pull-request/merge` for each viewer. */
export const mergeOptions: Readonly<Record<MergeAccess, MergeOptions>> = {
  writer: MergeOptionsSchema.parse({
    canMerge: true,
    methods: ['squash', 'merge', 'rebase'],
    defaultMethod: 'squash',
  }),
  reader: MergeOptionsSchema.parse({
    canMerge: false,
    methods: ['squash', 'merge', 'rebase'],
    defaultMethod: 'squash',
  }),
  'squash-only': MergeOptionsSchema.parse({
    canMerge: true,
    methods: ['squash'],
    defaultMethod: 'squash',
  }),
  // The organization asks for 1 approval, a team granted on the project for 2.
  'needs-approvals': MergeOptionsSchema.parse({
    canMerge: true,
    methods: ['squash', 'merge', 'rebase'],
    defaultMethod: 'squash',
    approvals: {
      required: 2,
      current: 1,
      headSha: mergeablePullRequest.head.sha,
      unproven: 0,
      changesRequested: false,
      sources: [
        { scope: 'organization', name: null, approvals: 1 },
        { scope: 'team', name: 'Platform', approvals: 2 },
      ],
    },
  }),
  'enough-approvals': MergeOptionsSchema.parse({
    canMerge: true,
    methods: ['squash', 'merge', 'rebase'],
    defaultMethod: 'squash',
    approvals: {
      required: 2,
      current: 2,
      headSha: mergeablePullRequest.head.sha,
      unproven: 0,
      changesRequested: false,
      sources: [
        { scope: 'organization', name: null, approvals: 1 },
        { scope: 'team', name: 'Platform', approvals: 2 },
      ],
    },
  }),
};

/**
 * A merge request on PR #95's head.
 *
 * @param n - Fixture number of its id.
 * @param changes - Fields to change.
 * @returns The card.
 */
function request(n: number, changes: Partial<MergeRequest>): MergeRequest {
  return MergeRequestSchema.parse({
    id: fixtureId(9, n),
    origin: 'person',
    requesterName: 'Camille Durand',
    method: 'squash',
    pullRequestNumber: mergeablePullRequest.number,
    headSha: mergeablePullRequest.head.sha,
    note: null,
    state: 'pending',
    deciderName: null,
    message: null,
    afterSeq: 4,
    createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 30),
    decidedAt: null,
    ...changes,
  });
}

/** The merge requests of {@link MERGE_SESSION_ID}: one declined, one pending from the agent. */
export const mergeRequests: readonly MergeRequest[] = [
  request(1, {
    note: 'The flag check looks good to me. Can we ship it before the event?',
    state: 'declined',
    deciderName: 'Alex Martin',
    message: 'Wait for the e2e run on the new image.',
    afterSeq: 3,
    createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 50),
    decidedAt: fixtureTime(FIXTURE_NOW_MINUTES - 45),
  }),
  request(2, {
    origin: 'agent',
    requesterName: null,
    afterSeq: 6,
  }),
];

/** The Info session's copy with merge request cards in its timeline. */
export const mergeSession: SessionDetail = SessionDetailSchema.parse({
  ...infoSession,
  id: MERGE_SESSION_ID,
  canWrite: true,
  mergeRequests,
});
