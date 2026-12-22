import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  MAX_ISSUE_DOCUMENT_COMMENTS,
  MAX_ISSUE_DOCUMENT_TEXT,
  MAX_RENDERED_MARKDOWN_ENTRIES,
  type IssueTrackerKind,
  type RenderedMarkdown,
  type SessionDetail,
  type SessionIssueDocument,
  SessionIssueDocumentSchema,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { DATABASE, type Db } from '../db/database.js';
import { DocumentReadCache, rateLimitProblem } from '../pull-requests/document-read-cache.js';
import {
  PublicRepositoryReader,
  servedByNoConnection,
} from '../source-control/public-repository-reader.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import type { IssueTrackerProvider, TrackerIssueDetail } from './issue-tracker-provider.js';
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
 * Keeps what the tracker's rendering resolved, without any entry a known
 * secret appears in (a redacted address would no longer be the tracker's).
 *
 * @param rendered - Images and references of a body, when the tracker said.
 * @returns The field to spread into the document, empty without a rendering.
 */
function renderedField(rendered: RenderedMarkdown | undefined): { rendered?: RenderedMarkdown } {
  if (rendered === undefined) return {};
  const clean = (text: string): boolean => secrets.redact(text) === text;
  return {
    rendered: {
      images: rendered.images
        .filter(({ source, url }) => clean(source) && clean(url))
        .slice(0, MAX_RENDERED_MARKDOWN_ENTRIES),
      links: rendered.links
        .filter(({ text, url }) => clean(text) && clean(url))
        .slice(0, MAX_RENDERED_MARKDOWN_ENTRIES),
    },
  };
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

/** How an issue was read, when not through a connection. */
interface PublicMeta {
  /** Read without a credential from the public repository. */
  publicRead?: true;
  /** The repository's host kind, for the provider link. */
  provider?: 'github' | 'gitlab';
}

async function issueDetail(
  client: IssueTrackerProvider,
  issueId: string,
  signal: AbortSignal,
): Promise<TrackerIssueDetail | null> {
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
}

function findIssue(client: IssueTrackerProvider, ref: string, signal: AbortSignal) {
  return client.search(ref, signal).then((matches) => {
    const match = matches.find(({ key }) => key.replace(/^#/, '') === ref);
    return match === undefined ? null : issueDetail(client, match.id, signal);
  });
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
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(IssueTrackersService) private readonly trackers: IssueTrackersService,
    @Inject(SourceControlRegistry) private readonly sourceControl: SourceControlRegistry,
    @Inject(PublicRepositoryReader) private readonly publicReader: PublicRepositoryReader,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('issue-trackers');
  }

  /**
   * Reads a session's linked issue.
   *
   * @param session - Session the caller may read.
   * @param ref - Issue number or tracker key, omitted for the linked issue.
   * @param authorizeProject - Enforces access to other issues before consulting their cache.
   * @returns The issue document.
   * @throws NotFoundException when the session has no linked issue or the
   *   tracker no longer has it; HttpException 429 while the tracker's
   *   `Retry-After` lasts, 502 or 503 when the tracker cannot be read.
   */
  async read(
    session: SessionDetail,
    ref: string | undefined,
    authorizeProject: () => Promise<void>,
  ): Promise<SessionIssueDocument> {
    if (ref === undefined) return this.readLinked(session.id);
    try {
      await authorizeProject();
    } catch (error) {
      if (!(error instanceof HttpException) || ![403, 404].includes(error.getStatus())) throw error;
      const linked = await this.readLinked(session.id);
      if (linked.key.replace(/^#/, '') === ref) return linked;
      throw error;
    }

    const scope = await this.db
      .selectFrom('projects')
      .select(['id', 'repo_url', 'organization_id'])
      .where('id', '=', session.projectId ?? '')
      .executeTakeFirst();
    if (scope === undefined) throw new NotFoundException('Issue not found');
    if (/^\d+$/.test(ref) && session.repoUrl !== null) {
      const repoUrl = session.repoUrl;
      const read: PublicMeta = {};
      return this.load(
        [session.id, repoUrl, ref],
        `github:${URL.parse(repoUrl)?.host ?? repoUrl}`,
        'github',
        async (signal) => {
          try {
            return await this.sourceControl.useRepository(
              repoUrl,
              scope.organization_id,
              ({ provider, canonical }) => {
                const client = provider.issueTracker?.(canonical);
                if (client === undefined) throw new NotFoundException('Issue tracker unavailable');
                return findIssue(client, ref, signal);
              },
              signal,
              'github',
            );
          } catch (error) {
            // A public repository no connection serves: read without a credential.
            if (!servedByNoConnection(error)) throw error;
            const target = await this.publicReader.target(repoUrl);
            if (target === null) throw error;
            read.publicRead = true;
            read.provider = target.provider;
            return this.publicReader.issue(target, Number(ref), signal);
          }
        },
        read,
      );
    }
    const tracker = await this.db
      .selectFrom('project_issue_trackers')
      .selectAll()
      .where('project_id', '=', scope.id)
      .executeTakeFirst();
    if (tracker === undefined || tracker.provider === 'github') {
      throw new NotFoundException('This project has no linked tracker for the issue');
    }
    return this.load(
      [session.id, tracker.id, ref, tracker.scope],
      `tracker:${tracker.provider}:${tracker.id}`,
      tracker.provider,
      (signal) => this.trackers.use(tracker, scope, (client) => findIssue(client, ref, signal)),
    );
  }

  private async readLinked(sessionId: string): Promise<SessionIssueDocument> {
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
    return this.load(
      [sessionId, tracker.id, issueId, tracker.scope],
      `tracker:${tracker.provider}:${tracker.id}`,
      tracker.provider,
      (signal) =>
        this.trackers.use(tracker, { repo_url, organization_id }, (client) =>
          issueDetail(client, issueId, signal),
        ),
    );
  }

  private async load(
    identity: unknown[],
    host: string,
    provider: IssueTrackerKind,
    read: (signal: AbortSignal) => Promise<TrackerIssueDetail | null>,
    meta: PublicMeta = {},
  ): Promise<SessionIssueDocument> {
    try {
      return await this.cache.get(JSON.stringify(identity), host, async () => {
        const issue = await read(AbortSignal.timeout(READ_TIMEOUT_MS));
        if (issue === null) throw new NotFoundException('The issue was not found in the tracker.');
        return SessionIssueDocumentSchema.parse({
          id: issue.id,
          key: secrets.redact(issue.key),
          title: secrets.redact(issue.title),
          url: secrets.redact(issue.url),
          status: issue.status === null ? null : secrets.redact(issue.status),
          provider: meta.provider ?? provider,
          ...(meta.publicRead === true ? { publicRead: true } : {}),
          body: documentText(issue.body),
          ...renderedField(issue.rendered),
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
                    ...renderedField(comment.rendered),
                    createdAt,
                  },
                ];
          }),
          commentCount: issue.commentCount,
          ...(issue.closedAs === undefined ? {} : { closedAs: issue.closedAs }),
          readAt: new Date().toISOString(),
        });
      });
    } catch (error) {
      if (!(error instanceof HttpException)) {
        this.logger.warn('issue read failed', {
          provider: meta.provider ?? provider,
          kind: error instanceof GitHostError ? error.kind : 'other',
        });
      }
      // A tracker asking to wait is a 429 with the wait, not a failure.
      throw rateLimitProblem(error) ?? readProblem(error);
    }
  }
}
