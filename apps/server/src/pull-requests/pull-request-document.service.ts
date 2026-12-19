import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  MAX_PULL_REQUEST_DOCUMENT_BODY,
  MAX_PULL_REQUEST_DOCUMENT_FILES,
  type PullRequestDocument,
  PullRequestDocumentSchema,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { DocumentReadCache, documentReadProblem } from './document-read-cache.js';

/** Bound of one document read (description and files, in parallel). */
const READ_TIMEOUT_MS = 10_000;

/**
 * Reads what the pull request view shows beyond the stored copy: the
 * description and the changed files, live from the git host.
 *
 * @remarks
 * The stored `PullRequestDetail` (title, state, checks, reviews, commits)
 * stays the source of the rest of the view; this read is the only one that
 * calls the host, through the session's source control connection, and is
 * cached briefly ({@link DocumentReadCache}). The caller checks that the
 * user may read the session.
 */
@Injectable()
export class PullRequestDocumentService {
  private readonly cache = new DocumentReadCache<PullRequestDocument>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
  ) {}

  /**
   * Reads the description and changed files of a session's pull request.
   *
   * @param sessionId - Session the caller may read.
   * @returns The document.
   * @throws NotFoundException when the session has no pull request, or the
   *   host no longer has it; HttpException 429, 501, 502 or 504 when the
   *   host cannot be read ({@link documentReadProblem}).
   */
  async read(sessionId: string): Promise<PullRequestDocument> {
    const row = await this.db
      .selectFrom('pull_requests')
      .innerJoin('sessions', 'sessions.id', 'pull_requests.session_id')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'pull_requests.number',
        'pull_requests.url',
        'pull_requests.host',
        'sessions.repo_url',
        'projects.organization_id',
      ])
      .where('pull_requests.session_id', '=', sessionId)
      .executeTakeFirst();
    const { number, url, host } = row ?? {};
    if (row?.repo_url == null || number == null || url == null || host === undefined) {
      throw new NotFoundException('This session has no pull request');
    }
    const repoUrl = row.repo_url;
    const key = JSON.stringify([sessionId, host, url.toLowerCase()]);
    try {
      return await this.cache.get(key, host, () =>
        this.registry.useRepository(
          repoUrl,
          row.organization_id,
          async ({ provider, canonical }) => {
            if (provider.changeRequests === null) {
              throw new NotFoundException('The connection cannot read pull requests');
            }
            const repository = { owner: canonical.owner, name: canonical.name, id: canonical.id };
            const signal = AbortSignal.timeout(READ_TIMEOUT_MS);
            const [pull, files] = await Promise.all([
              provider.changeRequests.getPullRequest(repository, number, { signal }),
              provider.listPullRequestFiles?.(repository, number, { signal }) ?? null,
            ]);
            if (pull.url.toLowerCase() !== url.toLowerCase()) {
              throw new NotFoundException('The pull request was not found on the provider.');
            }
            const body = secrets.redact(pull.body ?? '');
            return PullRequestDocumentSchema.parse({
              number,
              url: pull.url,
              body:
                body.length > MAX_PULL_REQUEST_DOCUMENT_BODY
                  ? `${body.slice(0, MAX_PULL_REQUEST_DOCUMENT_BODY - 1)}…`
                  : body,
              files: files?.slice(0, MAX_PULL_REQUEST_DOCUMENT_FILES) ?? null,
              filesTruncated: (files?.length ?? 0) > MAX_PULL_REQUEST_DOCUMENT_FILES,
              readAt: new Date().toISOString(),
            });
          },
          AbortSignal.timeout(READ_TIMEOUT_MS),
          host,
        ),
      );
    } catch (error) {
      throw documentReadProblem(error, 'pull request');
    }
  }
}
