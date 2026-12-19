import {
  WorkspaceChangesSchema,
  WorkspaceCommitsSchema,
  WorkspacePatchSchema,
  WorkspaceReviewRepositoriesSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../../../../../test/fixtures/v2/contracts';
import { json } from '../../../../../test/fixtures/v2/responses';
import { sessionEndpoint } from '../../../../../test/fixtures/v2/session/route';

declare module '../../../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    /** Whether the workspace advances between the file list and its patch. */
    workspaceReviewStale?: boolean;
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

export default {
  samples: [
    { name: 'review repositories', schema: WorkspaceReviewRepositoriesSchema, value: repositories },
    { name: 'review commits', schema: WorkspaceCommitsSchema, value: commits },
    { name: 'review changes', schema: WorkspaceChangesSchema, value: reviewChanges },
    { name: 'review patch', schema: WorkspacePatchSchema, value: patch },
    { name: 'review binary patch', schema: WorkspacePatchSchema, value: binary },
    { name: 'review oversized patch', schema: WorkspacePatchSchema, value: large },
  ],
  routes: [
    {
      ...get,
      respond: (request, options, match) =>
        options.workspaceReviewStale && match[2] === 'patch'
          ? json(200, { ...patch, snapshot: { ...snapshot, workingTree: 'f'.repeat(64) } })
          : get.respond(request, options, match),
    },
  ],
} satisfies FixtureContribution;
