import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  MAX_ISSUE_DOCUMENT_COMMENTS,
  MAX_ISSUE_DOCUMENT_TEXT,
  type SessionIssueDocument,
  SessionIssueDocumentSchema,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import { DocumentReadCache, rateLimitProblem } from '../pull-requests/document-read-cache.js';
import type { TrackerIssueDetail } from './issue-tracker-provider.js';
import { IssueTrackersService, readProblem } from './issue-trackers.service.js';

/** Bound of one issue read (issue and comments). */
const READ_TIMEOUT_MS = 8_000;

/**
 * Cuts provider text to the document's limit and removes known secrets.
 *
 * @param text - Provider text.
 * @returns Text that fits {@link MAX_ISSUE_DOCUMENT_TEXT}.
 */
function documentText(text: string): string {
  const clean = secrets.redact(text);
  return clean.length > MAX_ISSUE_DOCUMENT_TEXT
    ? `${clean.slice(0, MAX_ISSUE_DOCUMENT_TEXT - 1)}…`
    : clean;
}

/**
 * Keeps an ISO time a timestamp schema accepts.
 *
 * @param value - Provider time.
 * @returns The time in UTC, or null.
 */
function isoTime(value: string | null): string | null {
  if (value === null) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/**
 * Reads the issue a session was started from, live from the project's
 * tracker, for the session's issue view.
 *
 * @remarks
 * The link is `session_issues` (written when the session was created from
 * the issue); the tracker is the project's current link, so a session whose
 * tracker was replaced has no issue to show. Reads are cached for 30 seconds
 * per session ({@link DocumentReadCache}). The caller checks that the user
 * may read the session.
 */
@Injectable()
export class IssueDetailService {
  private readonly cache = new DocumentReadCache<SessionIssueDocument>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(IssueTrackersService) private readonly trackers: IssueTrackersService,
  ) {}

  /**
   * Reads a session's linked issue.
   *
   * @param sessionId - Session the caller may read.
   * @returns The issue document.
   * @throws NotFoundException when the session has no linked issue or the
   *   tracker no longer has it; HttpException 429 while the tracker's
   *   `Retry-After` lasts, 502 or 503 when the tracker cannot be read.
   */
  async read(sessionId: string): Promise<SessionIssueDocument> {
    const row = await this.db
      .selectFrom('session_issues')
      .innerJoin('project_issue_trackers', 'project_issue_trackers.id', 'session_issues.tracker_id')
      .innerJoin('projects', 'projects.id', 'project_issue_trackers.project_id')
      .selectAll('project_issue_trackers')
      .select(['session_issues.issue_id', 'projects.repo_url', 'projects.organization_id'])
      .where('session_issues.session_id', '=', sessionId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('This session has no linked issue');
    const { issue_id: issueId, repo_url, organization_id, ...tracker } = row;
    const key = JSON.stringify([sessionId, tracker.id, issueId]);
    try {
      return await this.cache.get(key, `tracker:${tracker.provider}:${tracker.id}`, async () => {
        const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
        const issue = await this.trackers.use(
          tracker,
          { repo_url, organization_id },
          async (client): Promise<TrackerIssueDetail | null> => {
            if (client.detail !== undefined) return client.detail(issueId, signal);
            const plain = await client.get(issueId, signal);
            return plain === null
              ? null
              : {
                  ...plain,
                  labels: [],
                  assignees: [],
                  author: null,
                  createdAt: null,
                  updatedAt: null,
                  comments: [],
                  commentCount: null,
                };
          },
        );
        if (issue === null) throw new NotFoundException('The issue was not found in the tracker.');
        return SessionIssueDocumentSchema.parse({
          id: issue.id,
          key: secrets.redact(issue.key),
          title: secrets.redact(issue.title),
          url: secrets.redact(issue.url),
          status: issue.status === null ? null : secrets.redact(issue.status),
          provider: tracker.provider,
          body: documentText(issue.body),
          labels: issue.labels.slice(0, 50).map((label) => secrets.redact(label).slice(0, 100)),
          assignees: issue.assignees.slice(0, 20).map((name) => name.slice(0, 200)),
          author: issue.author?.slice(0, 200) ?? null,
          createdAt: isoTime(issue.createdAt),
          updatedAt: isoTime(issue.updatedAt),
          comments: issue.comments.slice(0, MAX_ISSUE_DOCUMENT_COMMENTS).flatMap((comment) => {
            const createdAt = isoTime(comment.createdAt);
            return createdAt === null
              ? []
              : [
                  {
                    id: comment.id.slice(0, 100),
                    author: comment.author?.slice(0, 200) ?? null,
                    body: documentText(comment.body),
                    createdAt,
                  },
                ];
          }),
          commentCount: issue.commentCount,
          readAt: new Date().toISOString(),
        });
      });
    } catch (error) {
      // A tracker asking to wait is a 429 with the wait, not a failure.
      throw rateLimitProblem(error) ?? readProblem(error);
    }
  }
}
