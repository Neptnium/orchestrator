import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  MAX_PULL_REQUEST_DOCUMENT_BODY,
  MAX_PULL_REQUEST_DOCUMENT_FILES,
  parsePullRequestLink,
  repositoryDocumentMatches,
  type PullRequestDocument,
  PullRequestDocumentSchema,
} from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { DATABASE, type Db } from '../db/database.js';
import { renderedField } from '../github/github-rendered-markdown.js';
import {
  GitHostError,
  type PullRequestDetails,
  type PullRequestFileChange,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import {
  type PublicRepository,
  PublicRepositoryReader,
  servedByNoConnection,
} from '../source-control/public-repository-reader.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { DocumentReadCache, documentReadProblem } from './document-read-cache.js';
import { openedPullRequestDetail } from './pull-request-detail.js';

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
  private readonly logger: JsonLogger;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(PublicRepositoryReader) private readonly publicReader: PublicRepositoryReader,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('pull-requests');
  }

  /**
   * Reads the description and changed files of a session's pull request.
   *
   * @param sessionId - Session the caller may read.
   * @param requested - Number in the session's repository, or omitted for its own PR.
   * @param authorizeProject - Enforces project read access for other PRs before consulting the cache.
   * @returns The document.
   * @throws NotFoundException when the session has no pull request, or the
   *   host no longer has it; HttpException 429, 501, 502 or 504 when the
   *   host cannot be read ({@link documentReadProblem}).
   */
  async read(
    sessionId: string,
    requested: number | undefined,
    authorizeProject: () => Promise<void>,
  ): Promise<PullRequestDocument> {
    const row = await this.db
      .selectFrom('sessions')
      .leftJoin('pull_requests', 'sessions.id', 'pull_requests.session_id')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'pull_requests.number',
        'pull_requests.url',
        'pull_requests.host',
        'sessions.repo_url',
        'projects.organization_id',
      ])
      .where('sessions.id', '=', sessionId)
      .executeTakeFirst();
    const number = requested ?? row?.number;
    if (row?.repo_url == null || number == null) {
      throw new NotFoundException('This session has no pull request');
    }
    const ownUrl = row.number === number ? row.url : null;
    if (ownUrl === null) await authorizeProject();
    const repoUrl = row.repo_url;
    const host = ownUrl === null ? undefined : (row.host ?? undefined);
    const key = JSON.stringify([sessionId, repoUrl, number, ownUrl]);
    try {
      return await this.cache.get(key, URL.parse(repoUrl)?.host ?? repoUrl, () =>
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
              // With the host's own rendering: the view draws the description.
              provider.changeRequests.getPullRequest(repository, number, {
                signal,
                rendered: true,
              }),
              provider.listPullRequestFiles?.(repository, number, { signal }) ?? null,
            ]);
            return this.document(
              { provider: provider.provider, repository, url: canonical.url },
              number,
              ownUrl,
              pull,
              files,
            );
          },
          AbortSignal.timeout(READ_TIMEOUT_MS),
          host,
        ),
      );
    } catch (error) {
      if (servedByNoConnection(error)) {
        const target = await this.publicReader.target(repoUrl);
        if (target !== null) {
          try {
            return await this.cache.get(`public:${key}`, target.host, () =>
              this.readPublic(target, number, ownUrl),
            );
          } catch (publicError) {
            throw documentReadProblem(publicError, 'pull request');
          }
        }
      }
      this.logger.warn('pull request document read failed', {
        sessionId,
        kind: error instanceof GitHostError ? error.kind : 'other',
      });
      throw documentReadProblem(error, 'pull request');
    }
  }

  /**
   * Reads a public pull request without a credential, for a repository no
   * connection serves ({@link PublicRepositoryReader}): the view is read-only.
   * @param target - Where it is read.
   * @param number - Its number.
   * @param ownUrl - The session's own pull request URL, when it is that one.
   * @returns The document, marked `publicRead`.
   */
  private async readPublic(
    target: PublicRepository,
    number: number,
    ownUrl: string | null,
  ): Promise<PullRequestDocument> {
    const { details, files, moreFiles } = await this.publicReader.pullRequest(
      target,
      number,
      AbortSignal.timeout(READ_TIMEOUT_MS),
    );
    const repository = target.repository;
    return {
      ...this.document(
        {
          provider: target.provider,
          repository,
          url: `https://${target.host}/${repository.owner}/${repository.name}`,
        },
        number,
        ownUrl,
        details,
        files,
        moreFiles,
      ),
      publicRead: true,
    };
  }

  /**
   * Builds the document from what the host answered, checking it is the one asked for.
   * @param source - The host kind, repository and its URL.
   * @param number - The number asked for.
   * @param ownUrl - The session's own pull request URL, when it is that one.
   * @param pull - What the host answered.
   * @param files - Its changed files, or null.
   * @param moreFiles - Whether the host has more files than `files` holds.
   * @returns The document.
   * @throws NotFoundException when the host answered another pull request.
   */
  private document(
    source: {
      provider: string;
      repository: RepositoryRef;
      url: string;
    },
    number: number,
    ownUrl: string | null,
    pull: PullRequestDetails,
    files: PullRequestFileChange[] | null,
    moreFiles = false,
  ): PullRequestDocument {
    const { repository } = source;
    const link = parsePullRequestLink(pull.url);
    if (
      ownUrl !== null
        ? pull.url.toLowerCase() !== ownUrl.toLowerCase()
        : link === null ||
          link.number !== number ||
          link.provider !== source.provider ||
          !repositoryDocumentMatches(link, source.url)
    ) {
      throw new NotFoundException('The pull request was not found on the provider.');
    }
    const readAt = new Date();
    const detail =
      ownUrl === null
        ? openedPullRequestDetail({
            host: source.provider,
            repository,
            details: {
              ...pull,
              title: secrets.redact(pull.title),
              author: pull.author === null ? null : secrets.redact(pull.author),
              head: { ...pull.head, ref: secrets.redact(pull.head.ref) },
              base: { ...pull.base, ref: secrets.redact(pull.base.ref) },
            },
            readAt,
          })
        : null;
    const body = secrets.redact(pull.body ?? '');
    return PullRequestDocumentSchema.parse({
      number,
      url: pull.url,
      body:
        body.length > MAX_PULL_REQUEST_DOCUMENT_BODY
          ? `${body.slice(0, MAX_PULL_REQUEST_DOCUMENT_BODY - 1)}…`
          : body,
      ...renderedField(pull.rendered),
      files: files?.slice(0, MAX_PULL_REQUEST_DOCUMENT_FILES) ?? null,
      filesTruncated: moreFiles || (files?.length ?? 0) > MAX_PULL_REQUEST_DOCUMENT_FILES,
      readAt: readAt.toISOString(),
      detail: detail ?? undefined,
    });
  }
}
