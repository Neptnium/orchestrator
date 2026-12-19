import {
  MergeOptionsSchema,
  MergeRequestSchema,
  MergeResultSchema,
  PullRequestDetailSchema,
  SessionDetailSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../../contracts.ts';
import { json } from '../../responses.ts';
import { infoSessionHistory } from '../panels/info/data.ts';
import {
  MERGE_SESSION_ID,
  mergeablePullRequest,
  mergeOptions,
  mergeRequests,
  mergeSession,
  type MergeAccess,
} from './data.ts';

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /** Who views the merge control (`GET .../pull-request/merge`); `writer` when absent. */
    mergeAccess?: MergeAccess;
  }
}

export default {
  samples: [
    ...Object.entries(mergeOptions).map(([name, value]) => ({
      name: `merge options for a ${name}`,
      schema: MergeOptionsSchema,
      value,
    })),
    ...mergeRequests.map((value) => ({
      name: `merge request ${value.state}`,
      schema: MergeRequestSchema,
      value,
    })),
    { name: 'session with merge requests', schema: SessionDetailSchema, value: mergeSession },
  ],
  sessionStreams: () => ({
    [MERGE_SESSION_ID]: { status: mergeSession, events: [...infoSessionHistory] },
  }),
  routes: [
    {
      // Before the Review fixtures' catch-all for this route.
      method: 'GET',
      path: new RegExp(`^/api/sessions/(${MERGE_SESSION_ID})/pull-request$`),
      respond: () => json(200, PullRequestDetailSchema.parse(mergeablePullRequest)),
    },
    {
      method: 'GET',
      path: /^\/api\/sessions\/[^/]+\/pull-request\/merge$/,
      respond: (_request, options) => json(200, mergeOptions[options.mergeAccess ?? 'writer']),
    },
    {
      method: 'POST',
      path: /^\/api\/sessions\/[^/]+\/pull-request\/merge$/,
      respond: () => json(200, MergeResultSchema.parse({ merged: true, sha: 'c'.repeat(40) })),
    },
    {
      method: 'POST',
      path: /^\/api\/sessions\/[^/]+\/merge-requests$/,
      respond: () => json(200, mergeRequests[1]),
    },
    {
      method: 'POST',
      path: /^\/api\/sessions\/[^/]+\/merge-requests\/[^/]+$/,
      respond: () =>
        json(200, { ...mergeRequests[1], state: 'merged', deciderName: 'Alex Martin' }),
    },
  ],
} satisfies FixtureContribution;
