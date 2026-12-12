import {
  PullRequestApiErrorSchema,
  PullRequestDetailSchema,
  SessionDetailSchema,
  UsageReportSchema,
  type PullRequestApiError,
} from '@app/protocol';
import type { FixtureContribution, MockResponse } from '../../../contracts.ts';
import { error, json } from '../../../responses.ts';
import { sessionStreams } from '../../../streams.ts';
import {
  INFO_SESSION_ID,
  infoSession,
  infoSessionHistory,
  pullRequestVariants,
  samplePullRequests,
  usageScenarios,
  type PullRequestScenario,
  type UsageScenario,
} from './data.ts';

declare module '../../../contracts.ts' {
  interface MockApiOptions {
    /**
     * What `GET /api/sessions/:id/pull-request` answers for every session
     * (Info panel); the sample session's own pull request when absent.
     */
    infoPullRequest?: PullRequestScenario;
    /** What `GET /api/usage` answers (Info panel); `under-pace` when absent. */
    infoUsage?: UsageScenario;
  }
}

/** The error body of a server without git host for the repository. */
const NOT_CONFIGURED: PullRequestApiError = PullRequestApiErrorSchema.parse({
  statusCode: 501,
  error: 'Not Implemented',
  message: 'No git host is configured for this repository.',
  code: 'not_configured',
});

/**
 * Answers `GET /api/sessions/:id/pull-request` for a scenario.
 *
 * @param sessionId - The session asked for.
 * @param scenario - The scenario, or undefined for the sample's own answer.
 * @returns The response.
 */
function pullRequestResponse(
  sessionId: string,
  scenario: PullRequestScenario | undefined,
): MockResponse {
  switch (scenario) {
    case undefined: {
      const detail = samplePullRequests[sessionId];
      return detail === undefined
        ? error(404, 'Not Found', 'This session has no pull request')
        : json(200, detail);
    }
    case 'none':
      return error(404, 'Not Found', 'This session has no pull request');
    case 'not-configured':
      return json(501, NOT_CONFIGURED);
    case 'error':
      return error(502, 'Bad Gateway', 'The git host did not answer.');
    default:
      return json(200, pullRequestVariants[scenario]);
  }
}

/**
 * Answers `GET /api/usage` for a scenario.
 *
 * @param scenario - The scenario, or undefined for `under-pace`.
 * @returns The response.
 */
function usageResponse(scenario: UsageScenario | undefined): MockResponse {
  switch (scenario) {
    case 'missing':
      return error(404, 'Not Found', 'Cannot GET /api/usage');
    case 'error':
      return error(500, 'Internal Server Error', 'The usage reports could not be read.');
    default:
      return json(200, usageScenarios[scenario ?? 'under-pace']);
  }
}

export default {
  samples: [
    ...Object.entries(samplePullRequests).map(([id, value]) => ({
      name: `pull request of ${id}`,
      schema: PullRequestDetailSchema,
      value,
    })),
    ...Object.entries(pullRequestVariants).map(([name, value]) => ({
      name: `pull request scenario ${name}`,
      schema: PullRequestDetailSchema,
      value,
    })),
    ...Object.entries(usageScenarios).map(([name, value]) => ({
      name: `usage scenario ${name}`,
      schema: UsageReportSchema.array(),
      value,
    })),
    {
      name: 'Info session (speed-trap) with its toggles',
      schema: SessionDetailSchema,
      value: infoSession,
    },
  ],
  sessionStreams: () => ({
    [INFO_SESSION_ID]: { status: infoSession, events: [...infoSessionHistory] },
  }),
  routes: [
    {
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/pull-request$/,
      respond: (_request, options, match) => {
        const id = decodeURIComponent(match[1]!);
        return Object.hasOwn(sessionStreams(), id)
          ? pullRequestResponse(id, options.infoPullRequest)
          : error(404, 'Not Found', 'Session not found');
      },
    },
    {
      method: 'GET',
      path: '/api/usage',
      respond: (_request, options) => usageResponse(options.infoUsage),
    },
  ],
} satisfies FixtureContribution;
