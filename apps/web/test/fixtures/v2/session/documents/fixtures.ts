import { PullRequestDocumentSchema, SessionIssueDocumentSchema } from '@app/protocol';
import { makeEvent } from '../../../../fixtures.ts';
import type { FixtureContribution, MockResponse } from '../../contracts.ts';
import { error, json } from '../../responses.ts';
import { speedTrapPullRequest } from '../panels/info/data.ts';
import {
  BEAM_VOICE_REPO,
  beamVoiceSessionDetail,
  issueSessionId,
  longIssue,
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
    documentIssue?: 'long' | 'error' | 'gone';
    /**
     * What `GET /api/sessions/:id/pull-request/document` answers; the sample
     * description and files when absent.
     */
    documentPullRequest?: 'error' | 'no-files' | 'empty' | 'public';
    /** Replays the adjacent PR and issue links in the BeamVoice example. */
    beamVoiceLinks?: boolean;
  }
}

/**
 * Answers `GET /api/sessions/:id/issue`.
 *
 * @param sessionId - Session asked for.
 * @param scenario - Mock option.
 * @returns The response.
 */
function issueResponse(sessionId: string, scenario: 'long' | 'error' | 'gone' | undefined) {
  if (sessionId !== issueSessionId())
    return error(404, 'Not Found', 'This session has no linked issue');
  switch (scenario) {
    case 'long':
      return json(200, longIssue);
    case 'error':
      return error(502, 'Bad Gateway', 'Could not read the issue tracker. Try again.');
    case 'gone':
      return error(404, 'Not Found', 'The issue was not found in the tracker.');
    default:
      return json(200, sampleIssue);
  }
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

export default {
  eventStreams: ({ beamVoiceLinks }) => {
    if (beamVoiceLinks !== true) return {};
    const status = beamVoiceSessionDetail();
    const events = [
      makeEvent(1, 'turn.started', { turnId: 'repository-links' }),
      makeEvent(2, 'assistant.delta', {
        turnId: 'repository-links',
        messageId: 'repository-links-reply',
        text: `PR : ${BEAM_VOICE_REPO}/pull/3 — Issue : ${BEAM_VOICE_REPO}/issues/2`,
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
    {
      name: 'pull request document',
      schema: PullRequestDocumentSchema,
      value: samplePullRequestDocument,
    },
  ],
  routes: [
    {
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/issue$/,
      respond: (request, options, match) =>
        request.searchParams.get('ref') === '2'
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
          : issueResponse(decodeURIComponent(match[1]!), options.documentIssue),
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
