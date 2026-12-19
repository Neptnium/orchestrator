import { PullRequestDocumentSchema, SessionIssueDocumentSchema } from '@app/protocol';
import type { FixtureContribution, MockResponse } from '../../contracts.ts';
import { error, json } from '../../responses.ts';
import { issueSessionId, longIssue, sampleIssue, samplePullRequestDocument } from './data.ts';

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
    documentPullRequest?: 'error' | 'no-files' | 'empty';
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
function documentResponse(scenario: 'error' | 'no-files' | 'empty' | undefined): MockResponse {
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
    default:
      return json(200, samplePullRequestDocument);
  }
}

export default {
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
      respond: (_request, options, match) =>
        issueResponse(decodeURIComponent(match[1]!), options.documentIssue),
    },
    {
      method: 'GET',
      path: /^\/api\/sessions\/[^/]+\/pull-request\/document$/,
      respond: (_request, options) => documentResponse(options.documentPullRequest),
    },
  ],
} satisfies FixtureContribution;
