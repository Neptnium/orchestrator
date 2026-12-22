import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  MAX_ISSUE_DOCUMENT_COMMENTS,
  MAX_ISSUE_DOCUMENT_TEXT,
  type IssueReference,
  IssueReferenceSchema,
  type IssueTrackerKind,
  type SessionDetail,
  type SessionIssueDocument,
  SessionIssueDocumentSchema,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { GitHostError } from '../git-host/git-host-provider.js';
import { renderedField } from '../github/github-rendered-markdown.js';
import { DATABASE, type Db } from '../db/database.js';
import { DocumentReadCache, rateLimitProblem } from '../pull-requests/document-read-cache.js';
import {
  PublicRepositoryReader,
  servedByNoConnection,
} from '../source-control/public-repository-reader.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import type {
  IssueTrackerProvider,
  TrackerIssueDetail,
  TrackerIssueReference,
} from './issue-tracker-provider.js';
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

/** Issues of one lookup read from a provider at the same time. */
const LOOKUP_CONCURRENCY = 4;

/** Bound of one lookup, every reference included. */
const LOOKUP_TIMEOUT_MS = 10_000;

/**
 * The reference sent to the application, without known secrets.
 *
 * @param issue - What the provider answered.
 * @param provider - Tracker kind.
 * @returns The reference.
 */
function toReference(
  issue: TrackerIssueReference,
  provider: IssueReference['provider'],
): IssueReference {
  return IssueReferenceSchema.parse({
    id: issue.id,
    key: secrets.redact(issue.key),
    title: secrets.redact(issue.title),
    url: secrets.redact(issue.url),
    status: issue.status === null ? null : secrets.redact(issue.status),
    provider,
    ...(issue.closedAs === undefined ? {} : { closedAs: issue.closedAs }),
  });
}

/**
 * A reference that could not be read is no reference: its chip stays as it
 * is. Anything that is not a refusal of the provider or of the server is a
 * defect and is thrown again.
 *
 * @param error - What the read threw.
 * @returns Null.
 * @throws The error, when it is not a provider or HTTP failure or a timeout.
 */
function unreadable(error: unknown): null {
  if (
    error instanceof HttpException ||
    error instanceof GitHostError ||
    (error instanceof DOMException && error.name === 'TimeoutError')
  )
    return null;
  throw error;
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

/**
 * Reads the identity and state of one issue, for a reference chip: one
 * request to the provider, never its rendered body or its comments.
 *
 * @param client - Issue operations of the repository or the linked tracker.
 * @param ref - Issue number or tracker key.
 * @param signal - Bounds the read.
 * @returns The reference; null when no issue has that number or key.
 */
async function referenceOf(
  client: IssueTrackerProvider,
  ref: string,
  signal: AbortSignal,
): Promise<TrackerIssueReference | null> {
  if (client.reference !== undefined) return client.reference(ref, signal);
  const matches = await client.search(ref, signal);
  return matches.find(({ key }) => key.replace(/^#/, '') === ref) ?? null;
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
  private readonly references = new DocumentReadCache<IssueReference | null>();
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

  /**
   * Resolves the issues a text refers to, for its reference chips: identity
   * and state only.
   *
   * @remarks
   * One request to the provider per distinct reference at most (the issue by
   * its number, in the default representation: no rendered body, no
   * comments), four at a time (`LOOKUP_CONCURRENCY`), after the repository or
   * the tracker is resolved once for all of them; each answer is kept for 30
   * seconds and shared by concurrent viewers. A reference that is absent,
   * not an issue, or cannot be read (a rate limit included, which then holds
   * for the provider's `Retry-After`) is null: its chip keeps the look it
   * has without an answer.
   *
   * @param session - Session the caller may read.
   * @param refs - Repository issue numbers and linked tracker keys, at most
   *   `MAX_ISSUE_REFERENCE_LOOKUPS`.
   * @param authorizeProject - Enforces access to the project's issues.
   * @returns One reference or null per `refs` entry, in order.
   */
  async lookup(
    session: SessionDetail,
    refs: readonly string[],
    authorizeProject: () => Promise<void>,
  ): Promise<(IssueReference | null)[]> {
    try {
      await authorizeProject();
    } catch (error) {
      if (!(error instanceof HttpException) || ![403, 404].includes(error.getStatus())) throw error;
      return refs.map(() => null);
    }
    const scope = await this.db
      .selectFrom('projects')
      .select(['id', 'repo_url', 'organization_id'])
      .where('id', '=', session.projectId ?? '')
      .executeTakeFirst();
    if (scope === undefined) return refs.map(() => null);
    const distinct = [...new Set(refs)];
    const found = new Map<string, IssueReference | null>();
    const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
    // Reads each reference once, a few at a time, through the cache.
    const resolve = async (
      some: readonly string[],
      identity: (ref: string) => unknown[],
      host: string,
      read: (ref: string) => Promise<IssueReference | null>,
    ): Promise<void> => {
      let next = 0;
      const worker = async (): Promise<void> => {
        for (let ref = some[next]; ref !== undefined; ref = some[next]) {
          next += 1;
          const one = ref;
          found.set(
            one,
            await this.references
              .get(JSON.stringify(identity(one)), host, () => read(one))
              .catch(unreadable),
          );
        }
      };
      await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, some.length) }, worker));
    };

    // Numbers are issues of the session's repository: the repository is
    // resolved once for all of them.
    const repoUrl = session.repoUrl;
    const numbers = repoUrl === null ? [] : distinct.filter((ref) => /^\d+$/.test(ref));
    if (repoUrl !== null && numbers.length > 0) {
      const host = `github:${URL.parse(repoUrl)?.host ?? repoUrl}`;
      const identity = (ref: string): unknown[] => [scope.id, repoUrl, ref];
      try {
        await this.sourceControl.useRepository(
          repoUrl,
          scope.organization_id,
          async ({ provider, canonical }) => {
            const client = provider.issueTracker?.(canonical);
            if (client === undefined) return;
            await resolve(numbers, identity, host, async (ref) => {
              const issue = await referenceOf(client, ref, signal);
              return issue === null ? null : toReference(issue, 'github');
            });
          },
          signal,
          'github',
        );
      } catch (error) {
        // A public repository no connection serves: read without a credential.
        const target = servedByNoConnection(error)
          ? await this.publicReader.target(repoUrl).catch(unreadable)
          : unreadable(error);
        if (target !== null) {
          await resolve(numbers, identity, host, async (ref) => {
            const issue = await this.publicReader.issueReference(target, Number(ref), signal);
            return issue === null ? null : toReference(issue, issue.provider);
          });
        }
      }
    }

    // Anything else is a key of the project's linked tracker.
    const keys = distinct.filter((ref) => !numbers.includes(ref));
    if (keys.length > 0) {
      const tracker = await this.db
        .selectFrom('project_issue_trackers')
        .selectAll()
        .where('project_id', '=', scope.id)
        .executeTakeFirst();
      if (tracker !== undefined && tracker.provider !== 'github') {
        await this.trackers
          .use(tracker, scope, (client) =>
            resolve(
              keys,
              (ref) => [scope.id, tracker.id, ref, tracker.scope],
              `tracker:${tracker.provider}:${tracker.id}`,
              async (ref) => {
                const issue = await referenceOf(client, ref, signal);
                return issue === null ? null : toReference(issue, tracker.provider);
              },
            ),
          )
          .catch(unreadable);
      }
    }
    return refs.map((ref) => found.get(ref) ?? null);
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
