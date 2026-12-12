import {
  PullRequestDetailSchema,
  REVIEW_ERROR_HTTP_STATUS,
  ReviewApiErrorSchema,
  ReviewRunSchema,
  ReviewerAgentSchema,
  SessionReviewsSchema,
  decideReviewRequest,
  isTerminalReviewRunStatus,
  type ReviewApiError,
  type ReviewErrorCode,
  type ReviewRun,
  type ReviewTrigger,
  type ReviewerAgent,
} from '@app/protocol';
import type {
  FixtureContribution,
  MockApiOptions,
  MockResponse,
  MockRoute,
} from '../../../contracts.ts';
import { error, fields, json } from '../../../responses.ts';
import { FIXTURE_NOW } from '../../../shared/ids.ts';
import { workerBySlug } from '../../../shared/sessions.ts';
import {
  CREATED_REVIEW_ID,
  DEFAULT_REVIEW_SCENARIOS,
  DELIVERY_COMMAND_ID,
  HEAD_COMMIT,
  REVIEWER_SESSION_ID,
  REVIEW_SCENARIOS,
  allScenarioRuns,
  reviewScenario,
  reviewerSession,
  reviewerSessionEvents,
  reviewerSessionReviews,
  workerById,
  type ReviewScenario,
  type ReviewScenarioName,
} from './data.ts';

/*
 * Mock routes of the Review panel (docs/protocol.md, "Planned routes"):
 * the reviews and pull request of each sample worker in its scenario, and
 * the four review actions, answered with the protocol's own decisions
 * (`decideReviewRequest`, final statuses). Nothing is stored.
 */

declare module '../../../contracts.ts' {
  interface MockApiOptions {
    /**
     * Review panel scenario answered for every sample worker's reviews and
     * pull request; by default each worker's own (`DEFAULT_REVIEW_SCENARIOS`).
     */
    reviewScenario?: ReviewScenarioName;
  }
}

/** `/api/sessions/:id/reviews`. */
const SESSION_REVIEWS = /^\/api\/sessions\/([^/]+)\/reviews$/;

/** `/api/sessions/:id/pull-request`. */
const SESSION_PULL_REQUEST = /^\/api\/sessions\/([^/]+)\/pull-request$/;

/**
 * The scenario a worker session is answered with.
 *
 * @param sessionId - Session id.
 * @param options - Mock state.
 * @returns The scenario, or undefined for a session that is not a sample worker.
 */
function scenarioOf(
  sessionId: string,
  options: Readonly<MockApiOptions>,
): ReviewScenario | undefined {
  const worker = workerById(sessionId);
  if (worker === undefined) return undefined;
  const name = options.reviewScenario ?? DEFAULT_REVIEW_SCENARIOS[worker.slug] ?? 'no-pull-request';
  return reviewScenario(name, worker);
}

/**
 * A refusal of the review routes (`ReviewApiError`, 409).
 *
 * @param code - Refusal code.
 * @returns The response.
 */
export function reviewRefusal(code: ReviewErrorCode): MockResponse {
  const body: ReviewApiError = {
    statusCode: REVIEW_ERROR_HTTP_STATUS,
    error: 'Conflict',
    message: `Refused: ${code}`,
    code,
  };
  return json(REVIEW_ERROR_HTTP_STATUS, body);
}

/**
 * The failure of a scenario whose reviews cannot be read.
 *
 * @param status - HTTP status (404: no such route; 500: the server failed).
 * @returns The response.
 */
function readFailure(status: number): MockResponse {
  return status === 404
    ? error(404, 'Not Found', 'Cannot GET reviews')
    : error(status, 'Internal Server Error', 'The reviews could not be read');
}

/**
 * The run `POST .../reviews` creates: queued, for the head commit.
 *
 * @param sessionId - Worker session.
 * @param agent - The request's agent, or null for the session's reviewer.
 * @param trigger - The decided trigger.
 * @returns The run.
 */
export function createdRun(
  sessionId: string,
  agent: ReviewerAgent | null,
  trigger: ReviewTrigger,
): ReviewRun {
  const worker = workerById(sessionId) ?? workerBySlug('speed-trap');
  const { pullRequest } = reviewScenario('ready', worker);
  const { reviews } = reviewScenario('no-pull-request', worker);
  return ReviewRunSchema.parse({
    id: CREATED_REVIEW_ID,
    sessionId: worker.summary.id,
    reviewerSessionId: null,
    pullRequestNumber: pullRequest?.number ?? 99,
    pullRequestTitle: pullRequest?.title ?? worker.title,
    headCommit: pullRequest?.head.sha ?? HEAD_COMMIT,
    agent: agent ?? ('reviewer' in reviews ? reviews.reviewer : null),
    trigger,
    status: 'requested',
    verdict: null,
    summary: null,
    comments: [],
    delivery: null,
    reason: null,
    requestedAt: FIXTURE_NOW,
    startedAt: null,
    endedAt: null,
    archivedAt: null,
  });
}

/**
 * Finds a run of any scenario by id.
 *
 * @param reviewId - Run id.
 * @returns The run, or undefined.
 */
function runById(reviewId: string): ReviewRun | undefined {
  if (reviewId === CREATED_REVIEW_ID) {
    return createdRun(workerBySlug('speed-trap').summary.id, null, 'manual');
  }
  return allScenarioRuns().find((candidate) => candidate.id === reviewId);
}

/**
 * A route addressed by review run id (`/api/reviews/:id...`).
 *
 * @param method - HTTP method.
 * @param suffix - Path after the id, without anchors.
 * @param respond - Answers for a known run.
 * @returns The route.
 */
function reviewEndpoint(
  method: string,
  suffix: string,
  respond: (review: ReviewRun, body: unknown) => MockResponse,
): MockRoute {
  return {
    method,
    path: new RegExp(`^/api/reviews/([^/]+)${suffix}$`),
    respond: (request, _options, match) => {
      const review = runById(decodeURIComponent(match[1]!));
      return review === undefined
        ? error(404, 'Not Found', 'Review not found')
        : respond(review, request.body);
    },
  };
}

/** Speed-trap, whose scenarios are the validated samples. */
const speedTrap = workerBySlug('speed-trap');

export default {
  samples: [
    ...REVIEW_SCENARIOS.flatMap((name) => {
      const { reviews, pullRequest } = reviewScenario(name, speedTrap);
      return [
        ...('runs' in reviews
          ? [{ name: `reviews (${name})`, schema: SessionReviewsSchema, value: reviews }]
          : []),
        ...(pullRequest === null
          ? []
          : [
              {
                name: `pull request (${name})`,
                schema: PullRequestDetailSchema,
                value: pullRequest,
              },
            ]),
      ];
    }),
    {
      name: 'reviewer session reviews',
      schema: SessionReviewsSchema,
      value: reviewerSessionReviews,
    },
    {
      name: 'created review run',
      schema: ReviewRunSchema,
      value: createdRun(speedTrap.summary.id, null, 'manual'),
    },
    {
      name: 'review refusal',
      schema: ReviewApiErrorSchema,
      value: JSON.parse(reviewRefusal('already_reviewed').body) as unknown,
    },
  ],
  sessionStreams: () => ({
    [REVIEWER_SESSION_ID]: { status: reviewerSession, events: reviewerSessionEvents },
  }),
  routes: [
    {
      method: 'GET',
      path: SESSION_REVIEWS,
      respond: (_request, options, match) => {
        const sessionId = decodeURIComponent(match[1]!);
        if (sessionId === REVIEWER_SESSION_ID) return json(200, reviewerSessionReviews);
        const scenario = scenarioOf(sessionId, options);
        if (scenario === undefined) return error(404, 'Not Found', 'Session not found');
        return 'runs' in scenario.reviews
          ? json(200, scenario.reviews)
          : readFailure(scenario.reviews.status);
      },
    },
    {
      method: 'POST',
      path: SESSION_REVIEWS,
      respond: ({ body }, options, match) => {
        const sessionId = decodeURIComponent(match[1]!);
        const scenario = scenarioOf(sessionId, options);
        if (scenario === undefined) return error(404, 'Not Found', 'Session not found');
        if (!('runs' in scenario.reviews)) return readFailure(scenario.reviews.status);
        const input = fields(body);
        const agent = ReviewerAgentSchema.nullable().safeParse(input.agent ?? null);
        if (!agent.success) return error(400, 'Bad Request', 'Invalid agent');
        const summary = workerById(sessionId)?.summary.pullRequest ?? null;
        const pullRequest =
          scenario.pullRequest === null
            ? summary === null
              ? null
              : { state: summary.state, headCommit: HEAD_COMMIT }
            : { state: scenario.pullRequest.state, headCommit: scenario.pullRequest.head.sha };
        const decision = decideReviewRequest({
          pullRequest,
          runs: scenario.reviews.runs,
          requestedBy: 'user',
          rerun: input.rerun === true,
        });
        return decision.allowed
          ? json(201, createdRun(sessionId, agent.data, decision.trigger))
          : reviewRefusal(decision.code);
      },
    },
    {
      method: 'GET',
      path: SESSION_PULL_REQUEST,
      respond: (_request, options, match) => {
        const scenario = scenarioOf(decodeURIComponent(match[1]!), options);
        return scenario?.pullRequest === null || scenario === undefined
          ? error(404, 'Not Found', 'No pull request')
          : json(200, scenario.pullRequest);
      },
    },
    reviewEndpoint('POST', '/cancel', (review) =>
      isTerminalReviewRunStatus(review.status)
        ? reviewRefusal('already_finished')
        : json(200, { ...review, status: 'cancelled', endedAt: FIXTURE_NOW, reason: 'Cancelled.' }),
    ),
    reviewEndpoint('POST', '/deliver', (review) => {
      if (review.status !== 'completed' || review.comments.length === 0) {
        return reviewRefusal('not_completed');
      }
      if (review.delivery !== null) return reviewRefusal('already_delivered');
      return json(202, { commandId: DELIVERY_COMMAND_ID });
    }),
    reviewEndpoint('PATCH', '', (review, body) => {
      if (!isTerminalReviewRunStatus(review.status)) return reviewRefusal('not_finished');
      const archived = fields(body).archived === true;
      return json(200, { ...review, archivedAt: archived ? FIXTURE_NOW : null });
    }),
  ],
} satisfies FixtureContribution;
