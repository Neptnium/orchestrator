import {
  PullRequestDocumentSchema,
  type PullRequestState,
  SessionIssueDocumentSchema,
} from '@app/protocol';
import { makeEvent } from '../../../../fixtures.ts';
import type { FixtureContribution, MockApiOptions, MockResponse } from '../../contracts.ts';
import { error, json } from '../../responses.ts';
import { speedTrapPullRequest } from '../panels/info/data.ts';
import { sessionDetail, workerBySlug } from '../../shared/sessions.ts';
import { POLICY_MESSAGE } from './policy-message.ts';
import {
  BEAM_VOICE_REPO,
  beamVoiceSessionDetail,
  ISSUE_SESSION_SLUG,
  issueSessionId,
  longIssue,
  markdownIssue,
  sampleIssue,
  samplePullRequestDocument,
} from './data.ts';

const repositoryPull = PullRequestDocumentSchema.parse({
  ...samplePullRequestDocument,
  number: 3,
  url: 'https://git.example.com/you/cctf-2/pull/3',
  body: 'Adds a check for duplicate submissions.',
  detail: {
    ...speedTrapPullRequest,
    number: 3,
    url: 'https://git.example.com/you/cctf-2/pull/3',
    title: 'Validate duplicate submissions',
    checks: { state: 'none', items: [] },
    commits: [],
  },
});
const repositoryIssue = SessionIssueDocumentSchema.parse({
  ...sampleIssue,
  id: '2:902102',
  key: '#2',
  title: 'Track duplicate submissions',
  url: 'https://git.example.com/you/cctf-2/issues/2',
  body: 'Record repeated submissions in the challenge log.',
});

declare module '../../contracts.ts' {
  interface MockApiOptions {
    /**
     * What `GET /api/sessions/:id/issue` answers for the issue-backed
     * session (christmas-bauble); the sample issue when absent. Every other
     * session has no linked issue.
     */
    documentIssue?: 'long' | 'markdown' | 'error' | 'gone';
    /**
     * What `GET /api/sessions/:id/pull-request/document` answers; the sample
     * description and files when absent.
     */
    documentPullRequest?: 'error' | 'no-files' | 'empty' | 'public';
    /** Replays the adjacent PR and issue links in the BeamVoice example. */
    beamVoiceLinks?: boolean;
    /**
     * Replays, in the BeamVoice example, links to a pull request in each of
     * the four states (open, draft, merged, closed) and an issue in each of
     * the three (open, completed, not planned).
     */
    documentStates?: boolean;
    /**
     * Replays, in the BeamVoice example, the message of the end-to-end
     * test's policy step (`policy-message.ts`): an alert, a formula, a
     * diagram that is drawn, one that is refused, and an image.
     */
    policyMessage?: boolean;
  }
}

/**
 * Answers `GET /api/sessions/:id/issue`.
 *
 * @param sessionId - Session asked for.
 * @param scenario - Mock option.
 * @returns The response.
 */
function issueResponse(
  sessionId: string,
  scenario: 'long' | 'markdown' | 'error' | 'gone' | undefined,
) {
  if (sessionId !== issueSessionId())
    return error(404, 'Not Found', 'This session has no linked issue');
  switch (scenario) {
    case 'long':
      return json(200, longIssue);
    case 'markdown':
      return json(200, markdownIssue);
    case 'error':
      return error(502, 'Bad Gateway', 'Could not read the issue tracker. Try again.');
    case 'gone':
      return error(404, 'Not Found', 'The issue was not found in the tracker.');
    default:
      return json(200, sampleIssue);
  }
}

/**
 * Answers `GET /api/sessions/:id/issue`, with or without `?ref=`.
 *
 * @param ref - Another issue's number or key; null for the session's own.
 * @param options - Mock options.
 * @param sessionId - Session asked for.
 * @returns The response.
 */
function issueAnswer(
  ref: string | null,
  options: Readonly<MockApiOptions>,
  sessionId: string,
): MockResponse {
  const state = (
    STATE_ISSUES as Partial<Record<number, (typeof STATE_ISSUES)[keyof typeof STATE_ISSUES]>>
  )[Number(ref)];
  if (options.documentStates === true && state !== undefined) {
    return json(200, {
      ...repositoryIssue,
      id: `${ref ?? ''}:90${ref ?? ''}`,
      key: `#${ref ?? ''}`,
      url: `${statesRepository()}/issues/${ref ?? ''}`,
      ...state,
    });
  }
  if (options.documentIssue === 'markdown' && ref === '1') {
    // The issue the GitHub-flavoured body refers to as `#1`.
    return json(200, {
      ...repositoryIssue,
      id: '1:901101',
      key: '#1',
      title: 'Rendu Markdown : première issue',
      url: 'https://git.example.com/you/cctf-2/issues/1',
    });
  }
  return ref === '2'
    ? json(
        200,
        options.beamVoiceLinks === true
          ? {
              ...repositoryIssue,
              title: 'Review server configuration',
              url: `${BEAM_VOICE_REPO}/issues/2`,
            }
          : repositoryIssue,
      )
    : issueResponse(sessionId, options.documentIssue);
}

/**
 * Answers `GET /api/sessions/:id/pull-request/document`.
 *
 * @param scenario - Mock option.
 * @returns The response.
 */
function documentResponse(
  scenario: 'error' | 'no-files' | 'empty' | 'public' | undefined,
): MockResponse {
  switch (scenario) {
    case 'error':
      return error(
        502,
        'Bad Gateway',
        'Could not reach the provider to read the pull request. Try again.',
      );
    case 'no-files':
      return json(200, { ...samplePullRequestDocument, files: null });
    case 'empty':
      return json(200, { ...samplePullRequestDocument, body: '', files: [] });
    case 'public':
      // Read without a connection: the view is read-only.
      return json(200, { ...samplePullRequestDocument, publicRead: true });
    default:
      return json(200, samplePullRequestDocument);
  }
}

/**
 * The `documentStates` example's session: the issue worker as REST and the
 * stream both describe it, so its links are in its own repository on every
 * layout.
 * @returns Its detail, at the end of the example's two events.
 */
function statesSession() {
  return { ...sessionDetail(workerBySlug(ISSUE_SESSION_SLUG)), lastSeq: 2 };
}

/**
 * The web address of the `documentStates` example's repository.
 * @returns The repository URL without `.git`.
 */
function statesRepository(): string {
  return (statesSession().repoUrl ?? '').replace(/\.git$/, '');
}

/** The pull request states of the `documentStates` example, by number. */
const STATE_PULLS = { 11: 'open', 12: 'draft', 13: 'merged', 14: 'closed' } as const;

/** The issue states of the `documentStates` example, by number. */
const STATE_ISSUES = {
  21: { status: 'open', title: 'Echo on long calls' },
  22: { status: 'closed', closedAs: 'completed', title: 'Reconnect after a network drop' },
  23: { status: 'closed', closedAs: 'not_planned', title: 'Voice changer presets' },
} as const;

export default {
  eventStreams: ({ beamVoiceLinks, documentStates, policyMessage }) => {
    if (beamVoiceLinks !== true && documentStates !== true && policyMessage !== true) return {};
    const status = documentStates === true ? statesSession() : beamVoiceSessionDetail();
    const repository = statesRepository();
    const events = [
      makeEvent(1, 'turn.started', { turnId: 'repository-links' }),
      makeEvent(2, 'assistant.delta', {
        turnId: 'repository-links',
        messageId: 'repository-links-reply',
        text:
          policyMessage === true
            ? POLICY_MESSAGE
            : documentStates === true
              ? [
                  'Pull requests:',
                  ...Object.keys(STATE_PULLS).map((number) => `- ${repository}/pull/${number}`),
                  '',
                  'Issues:',
                  ...Object.keys(STATE_ISSUES).map((number) => `- ${repository}/issues/${number}`),
                ].join('\n')
              : `PR : ${BEAM_VOICE_REPO}/pull/3 — Issue : ${BEAM_VOICE_REPO}/issues/2`,
      }),
    ];
    return {
      [`/api/sessions/${status.id}/stream`]: [
        { event: 'status', data: status },
        ...events.map((data) => ({ event: 'session-event', data })),
      ],
    };
  },
  samples: [
    { name: 'session issue', schema: SessionIssueDocumentSchema, value: sampleIssue },
    { name: 'long session issue', schema: SessionIssueDocumentSchema, value: longIssue },
    { name: 'markdown session issue', schema: SessionIssueDocumentSchema, value: markdownIssue },
    {
      name: 'pull request document',
      schema: PullRequestDocumentSchema,
      value: samplePullRequestDocument,
    },
  ],
  routes: [
    {
      method: 'GET',
      path: /^\/api\/projects\/[^/]+\/pull-requests\/lookup$/,
      // The chips' previews: by state in the documentStates example, unknown otherwise.
      respond: (request, options) =>
        json(
          200,
          request.searchParams.getAll('url').map((url) => {
            const number = Number(url.slice(`${statesRepository()}/pull/`.length));
            const state = (STATE_PULLS as Partial<Record<number, PullRequestState>>)[number];
            return options.documentStates !== true || state === undefined
              ? null
              : {
                  title: `${state[0]!.toUpperCase()}${state.slice(1)}: audio pipeline change`,
                  state,
                  head: `feature/${state}`,
                  base: 'main',
                  author: 'beam-dev',
                  checks: null,
                  reviewState: 'none',
                  updatedAt: '2026-12-20T10:00:00.000Z',
                };
          }),
        ),
    },
    {
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/issue$/,
      respond: (request, options, match) =>
        issueAnswer(request.searchParams.get('ref'), options, decodeURIComponent(match[1]!)),
    },
    {
      // Identity and state of the issues a text refers to, in one request.
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/issues\/lookup$/,
      respond: (request, options, match) =>
        json(
          200,
          request.searchParams.getAll('ref').map((ref) => {
            const answer = issueAnswer(ref, options, decodeURIComponent(match[1]!));
            if (answer.status !== 200) return null;
            const issue = SessionIssueDocumentSchema.parse(JSON.parse(answer.body));
            if (issue.key.replace(/^#/, '') !== ref) return null;
            const { id, key, title, url, status, provider, closedAs } = issue;
            return { id, key, title, url, status, provider, ...(closedAs ? { closedAs } : {}) };
          }),
        ),
    },
    {
      method: 'GET',
      path: /^\/api\/sessions\/[^/]+\/pull-request\/document$/,
      respond: (request, options) => {
        const number = request.searchParams.get('number');
        if (number === '3') return json(200, repositoryPull);
        if (number !== null) return error(404, 'Not Found', 'Pull request not found');
        return documentResponse(options.documentPullRequest);
      },
    },
  ],
} satisfies FixtureContribution;
