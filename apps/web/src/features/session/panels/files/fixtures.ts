import {
  ReviewThreadSchema,
  ReviewThreadsSchema,
  WorkspaceChangesSchema,
  WorkspaceCommitsSchema,
  WorkspacePatchSchema,
  WorkspaceReviewRepositoriesSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../../../../../test/fixtures/v2/contracts';
import { fixtureTime } from '../../../../../test/fixtures/v2/shared/ids';
import { json } from '../../../../../test/fixtures/v2/responses';
import { sessionEndpoint } from '../../../../../test/fixtures/v2/session/route';

declare module '../../../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    /** Whether the workspace advances between the file list and its patch. */
    workspaceReviewStale?: boolean;
    /** Discussion state for the workspace review screenshots. */
    workspaceReviewDiscussion?: 'inline' | 'outdated';
  }
}

/** Sample file path used in the review screenshots and tests. */
export const reviewPath = 'src/dispatch.ts';

/** A commit available in the sample branch history. */
export const reviewCommit = '7a'.repeat(20);

const deliveryQueue = 'src/delivery/queue.ts';
const binaryPath = 'assets/truck.png';
const largePath =
  'fixtures/regional-delivery-window-estimates-and-vehicle-availability-report.json';
const patchIdentity = 'b'.repeat(64);
const queueIdentity = 'c'.repeat(64);
const binaryIdentity = 'd'.repeat(64);
const largeIdentity = 'e'.repeat(64);
const secondRepo = 'ee000000-0000-4000-8000-000000000022';
const repositories = WorkspaceReviewRepositoriesSchema.parse([
  { id: 'root', name: 'sleigh-bus' },
  { id: secondRepo, name: 'route-planner' },
]);
const snapshot = { head: reviewCommit, workingTree: 'a'.repeat(64) };

const commits = WorkspaceCommitsSchema.parse({
  repository: 'root',
  snapshot,
  truncated: false,
  commits: [{ sha: reviewCommit, subject: 'Handle delivery retries' }],
});

/** Default changed files returned for the working tree. */
export const reviewChanges = WorkspaceChangesSchema.parse({
  repository: 'root',
  snapshot,
  truncated: false,
  files: [
    {
      path: reviewPath,
      previousPath: null,
      status: 'modified',
      additions: 3,
      deletions: 1,
      identity: patchIdentity,
      viewed: false,
    },
    {
      path: deliveryQueue,
      previousPath: 'src/queue.ts',
      status: 'renamed',
      additions: 0,
      deletions: 0,
      identity: queueIdentity,
      viewed: true,
    },
    {
      path: binaryPath,
      previousPath: null,
      status: 'added',
      additions: null,
      deletions: null,
      identity: binaryIdentity,
      viewed: false,
    },
    {
      path: largePath,
      previousPath: null,
      status: 'added',
      additions: 17094,
      deletions: 0,
      identity: largeIdentity,
      viewed: false,
    },
  ],
});

const patch = WorkspacePatchSchema.parse({
  repository: 'root',
  snapshot,
  path: reviewPath,
  identity: patchIdentity,
  kind: 'text',
  patch:
    [
      'diff --git a/src/dispatch.ts b/src/dispatch.ts',
      '--- a/src/dispatch.ts',
      '+++ b/src/dispatch.ts',
      '@@ -4,4 +4,6 @@',
      ' export async function dispatch(order: Order) {',
      '-  return send(order);',
      '+  const response = await send(order);',
      '+  if (response.retry) await queue(order);',
      '+  return response;',
      ' }',
    ].join('\n') + '\n',
});

const binary = WorkspacePatchSchema.parse({
  ...patch,
  path: binaryPath,
  identity: binaryIdentity,
  kind: 'binary',
  patch: null,
});
const large = WorkspacePatchSchema.parse({
  ...patch,
  path: largePath,
  identity: largeIdentity,
  kind: 'too_large',
  patch: null,
});

const get = sessionEndpoint(
  'GET',
  /\/workspace\/(repositories|commits|changes|patch)/,
  (_, { searchParams }, match) => {
    const repository = searchParams.get('repository');
    switch (match[2]) {
      case 'repositories':
        return json(200, repositories);
      case 'commits':
        return json(200, { ...commits, repository });
      case 'changes':
        return json(200, {
          ...reviewChanges,
          repository,
          files:
            repository === secondRepo
              ? []
              : searchParams.get('scope') === 'commit'
                ? reviewChanges.files.filter(({ path }) => path === deliveryQueue)
                : reviewChanges.files,
        });
      default: {
        const file = searchParams.get('path');
        if (file === binary.path) return json(200, binary);
        if (file === large.path) return json(200, large);
        if (file === deliveryQueue) {
          return json(200, {
            ...patch,
            path: file,
            identity: queueIdentity,
            patch:
              'diff --git a/src/queue.ts b/src/delivery/queue.ts\nrename from src/queue.ts\nrename to src/delivery/queue.ts\n',
          });
        }
        return json(200, patch);
      }
    }
  },
);

/** Default discussion response for workspace review fixtures. */
export const emptyReviewThreads = ReviewThreadsSchema.parse({
  threads: [],
  repositories,
  canModerate: true,
  canSend: true,
});

/** A discussion anchored to two lines added in the sample patch. */
export const inlineReviewThread = ReviewThreadSchema.parse({
  id: 'ee000000-0000-4000-8000-000000000033',
  anchor: {
    repository: 'root',
    path: reviewPath,
    comparison: { scope: 'uncommitted' },
    side: 'new',
    start: 5,
    end: 6,
    identity: patchIdentity,
    quote: '  const response = await send(order);\n  if (response.retry) await queue(order);',
  },
  createdAt: fixtureTime(11),
  resolvedAt: null,
  sentAt: null,
  sentBy: null,
  comments: [
    {
      id: 'ee000000-0000-4000-8000-000000000044',
      author: { id: 'ee000000-0000-4000-8000-000000000055', name: 'Camille' },
      body: 'Does the queue deduplicate retries for the same delivery?',
      createdAt: fixtureTime(11),
      editedAt: null,
      deleted: false,
    },
  ],
});

/** A discussion whose selected code is absent from the sample patch. */
export const outdatedReviewThread = ReviewThreadSchema.parse({
  ...inlineReviewThread,
  id: 'ee000000-0000-4000-8000-000000000077',
  anchor: {
    ...inlineReviewThread.anchor,
    identity: '8'.repeat(64),
    start: 16,
    end: 16,
    quote: '  retryImmediately(order);',
  },
  comments: [
    {
      ...inlineReviewThread.comments[0],
      id: 'ee000000-0000-4000-8000-000000000088',
      body: 'Would this retry bypass the delivery limit?',
    },
  ],
});

const discussions = sessionEndpoint('GET', /\/workspace\/threads/, () =>
  json(200, emptyReviewThreads),
);

export default {
  samples: [
    { name: 'review repositories', schema: WorkspaceReviewRepositoriesSchema, value: repositories },
    { name: 'review commits', schema: WorkspaceCommitsSchema, value: commits },
    { name: 'review changes', schema: WorkspaceChangesSchema, value: reviewChanges },
    { name: 'review patch', schema: WorkspacePatchSchema, value: patch },
    { name: 'review binary patch', schema: WorkspacePatchSchema, value: binary },
    { name: 'review oversized patch', schema: WorkspacePatchSchema, value: large },
    { name: 'empty review discussion', schema: ReviewThreadsSchema, value: emptyReviewThreads },
    {
      name: 'inline and outdated review discussions',
      schema: ReviewThreadsSchema,
      value: { ...emptyReviewThreads, threads: [inlineReviewThread, outdatedReviewThread] },
    },
  ],
  routes: [
    {
      ...discussions,
      respond: (request, options, match) =>
        options.workspaceReviewDiscussion === undefined
          ? discussions.respond(request, options, match)
          : json(200, {
              ...emptyReviewThreads,
              threads: [
                options.workspaceReviewDiscussion === 'inline'
                  ? inlineReviewThread
                  : outdatedReviewThread,
              ],
            }),
    },
    {
      ...get,
      respond: (request, options, match) =>
        options.workspaceReviewStale && match[2] === 'patch'
          ? json(200, { ...patch, snapshot: { ...snapshot, workingTree: 'f'.repeat(64) } })
          : get.respond(request, options, match),
    },
  ],
} satisfies FixtureContribution;
