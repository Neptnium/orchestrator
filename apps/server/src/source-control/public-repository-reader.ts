import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { APP_SLUG, MAX_PULL_REQUEST_DOCUMENT_FILES } from '@app/protocol';
import { z } from 'zod';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import {
  GitHostError,
  type PullRequestDetails,
  type PullRequestFileChange,
  type RepositoryRef,
} from '../git-host/git-host-provider.js';
import { githubIssues } from '../github/github-issues.js';
import { GITHUB_ANONYMOUS_AUTH, GitHubHttp } from '../github/github-http.js';
import { GITHUB_FULL_MEDIA_TYPE } from '../github/github-rendered-markdown.js';
import {
  parseGitHub,
  PullRequestDetailsSchema as GitHubPullRequestSchema,
  toPullRequestDetails as gitHubDetails,
} from '../github/github-schemas.js';
import { GitLabHttp } from '../gitlab/gitlab-http.js';
import {
  MergeRequestSchema,
  parseGitLab,
  repositoryRefOf,
  toPullRequestDetails as gitLabDetails,
} from '../gitlab/gitlab-schemas.js';
import type {
  IssueTrackerProvider,
  TrackerIssueDetail,
  TrackerIssueReference,
} from '../issue-trackers/issue-tracker-provider.js';
import { SourceControlRegistry } from './source-control-registry.js';

/** Where a public repository is read without a credential. */
export interface PublicRepository {
  /** `github` or `gitlab`. */
  provider: 'github' | 'gitlab';
  /** Host of its pages. */
  host: string;
  /** Its API base URL (GitHub) or origin (GitLab). */
  apiUrl: string;
  /** Owner (namespace) and name. */
  repository: RepositoryRef;
}

const GitHubFileSchema = z.object({
  filename: z.string(),
  status: z.string(),
  additions: z.number().nullish(),
  deletions: z.number().nullish(),
  previous_filename: z.string().nullish(),
});

const FILE_STATUSES: Readonly<Record<string, PullRequestFileChange['status']>> = {
  added: 'added',
  copied: 'added',
  removed: 'removed',
  renamed: 'renamed',
  modified: 'modified',
  changed: 'modified',
};

const GitLabIssueSchema = z.object({
  id: z.number(),
  iid: z.number(),
  title: z.string(),
  description: z.string().nullish(),
  state: z.string(),
  web_url: z.string(),
  labels: z.array(z.string()).nullish(),
  assignees: z.array(z.object({ username: z.string() })).nullish(),
  author: z.object({ username: z.string() }).nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  user_notes_count: z.number().nullish(),
});

/**
 * Reads a public pull request, merge request or issue without any
 * credential, for the document views of a repository no source control
 * connection serves.
 *
 * @remarks
 * Only on github.com, gitlab.com and the hosts of the installation's own
 * connections (a self-hosted GitLab, say): anonymous calls go nowhere else.
 * The host answers a private or missing repository with 404, which the view
 * shows as "not found or private". No user's or organization's credential is
 * ever used here, so nothing private can be shown. GitHub's anonymous rate
 * limit is shared by the installation; its answers are cached by the HTTP
 * client and briefly by the document views.
 */
@Injectable()
export class PublicRepositoryReader {
  private readonly logger: JsonLogger;
  private readonly gitHubClients = new Map<string, GitHubHttp>();
  private readonly gitLabClients = new Map<string, GitLabHttp>();

  constructor(
    @Inject(SourceControlRegistry) private readonly registry: SourceControlRegistry,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('public-repositories');
  }

  /**
   * Where a repository URL can be read anonymously.
   *
   * @param repoUrl - Repository URL of a session or project.
   * @returns The provider, API and repository; null for a host the server
   *   does not read anonymously.
   */
  async target(repoUrl: string): Promise<PublicRepository | null> {
    const url = URL.parse(repoUrl);
    if (url === null || url.protocol !== 'https:') return null;
    const host = url.host.toLowerCase();
    const path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (host === 'github.com') {
      return this.github(host, 'https://api.github.com', path);
    }
    if (host === 'gitlab.com') return this.gitlab(host, 'https://gitlab.com', path);
    const record = (await this.registry.connections()).find(
      (candidate) => candidate.repositoryHost.toLowerCase() === host,
    );
    if (record?.provider === 'github') return this.github(host, record.apiUrl, path);
    if (record?.provider === 'gitlab') return this.gitlab(host, record.baseUrl, path);
    return null;
  }

  private github(host: string, apiUrl: string, path: string): PublicRepository | null {
    const [owner, name, ...rest] = path.split('/');
    if (owner === undefined || name === undefined || rest.length > 0) return null;
    return { provider: 'github', host, apiUrl, repository: { owner, name } };
  }

  private gitlab(host: string, origin: string, path: string): PublicRepository | null {
    if (!path.includes('/')) return null;
    return { provider: 'gitlab', host, apiUrl: origin, repository: repositoryRefOf(path) };
  }

  /**
   * Reads a public pull request (merge request) and its changed files.
   *
   * @param target - From {@link PublicRepositoryReader.target}.
   * @param number - Its number (`iid` on GitLab).
   * @param signal - Aborts the calls.
   * @returns The pull request, its files (null where not read, at most
   *   `MAX_PULL_REQUEST_DOCUMENT_FILES`) and whether there are more.
   * @throws HttpException 404 "not found or private", 429 with the time to
   *   try again, or the host's other failures as `GitHostError`.
   */
  async pullRequest(
    target: PublicRepository,
    number: number,
    signal: AbortSignal,
  ): Promise<{
    details: PullRequestDetails;
    files: PullRequestFileChange[] | null;
    /** True when the pull request changes more files than the list holds. */
    moreFiles: boolean;
  }> {
    return this.answering(target, 'pull request', async () => {
      const { owner, name } = target.repository;
      if (target.provider === 'github') {
        const http = this.gitHub(target.apiUrl);
        const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${String(number)}`;
        const pull = await http.request({
          method: 'GET',
          path: base,
          // With GitHub's own rendering of the description, for the view.
          accept: GITHUB_FULL_MEDIA_TYPE,
          conditional: false,
          auth: GITHUB_ANONYMOUS_AUTH,
          signal,
        });
        // Every page up to the document's limit; more pages past it are said.
        const files: PullRequestFileChange[] = [];
        let next: string | null = `${base}/files`;
        let query: Record<string, number> | undefined = { per_page: 100 };
        while (next !== null && files.length < MAX_PULL_REQUEST_DOCUMENT_FILES) {
          const page = await http.request({
            method: 'GET',
            path: next,
            ...(query === undefined ? {} : { query }),
            auth: GITHUB_ANONYMOUS_AUTH,
            signal,
          });
          files.push(
            ...parseGitHub(z.array(GitHubFileSchema), page.body, 'pull request files').map(
              (file) => ({
                path: file.filename,
                previousPath: file.previous_filename ?? null,
                status: FILE_STATUSES[file.status] ?? 'modified',
                additions: file.additions ?? null,
                deletions: file.deletions ?? null,
              }),
            ),
          );
          next = page.nextUrl;
          query = undefined;
        }
        return {
          details: gitHubDetails(parseGitHub(GitHubPullRequestSchema, pull.body, 'pull request')),
          files: files.slice(0, MAX_PULL_REQUEST_DOCUMENT_FILES),
          moreFiles: next !== null || files.length > MAX_PULL_REQUEST_DOCUMENT_FILES,
        };
      }
      const answer = await this.gitLab(target.apiUrl).request({
        method: 'GET',
        path: `/projects/${encodeURIComponent(`${owner}/${name}`)}/merge_requests/${String(number)}`,
        token: '',
        signal,
      });
      return {
        details: gitLabDetails(
          parseGitLab(MergeRequestSchema, answer.body, 'merge request'),
          target.repository,
        ),
        // GitLab's file list of a merge request needs another call per page:
        // the view shows the description without it.
        files: null,
        moreFiles: false,
      };
    });
  }

  /**
   * Reads a public issue by its number.
   *
   * @param target - From {@link PublicRepositoryReader.target}.
   * @param number - Its number (`iid` on GitLab).
   * @param signal - Aborts the calls.
   * @returns The issue, or null when the number is a pull request (GitHub).
   * @throws HttpException 404 "not found or private", 429 with the time to
   *   try again, or the host's other failures as `GitHostError`.
   */
  async issue(
    target: PublicRepository,
    number: number,
    signal: AbortSignal,
  ): Promise<TrackerIssueDetail | null> {
    return this.answering(target, 'issue', async () => {
      if (target.provider === 'github') {
        const tracker = this.gitHubIssues(target);
        // A number is read directly, without the search API.
        const [found] = await tracker.search(String(number), signal);
        // GitHub answers a private repository like a missing one.
        if (found === undefined) throw new GitHostError('not_found', 'Issue not found');
        const detail = await tracker.detail?.(found.id, signal);
        if (detail !== undefined) return detail;
        const plain = await tracker.get(found.id, signal);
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
      const raw = await this.gitLabIssue(target, number, signal);
      return {
        id: String(raw.id),
        key: `#${String(raw.iid)}`,
        title: raw.title,
        url: raw.web_url,
        status: raw.state,
        body: raw.description ?? '',
        labels: raw.labels ?? [],
        assignees: (raw.assignees ?? []).map(({ username }) => username),
        author: raw.author?.username ?? null,
        createdAt: raw.created_at ?? null,
        updatedAt: raw.updated_at ?? null,
        // Comments need another call; the count says how many there are.
        comments: [],
        commentCount: raw.user_notes_count ?? null,
        // GitLab has no "not planned": a closed issue is completed.
        ...(raw.state === 'closed' ? { closedAs: 'completed' as const } : {}),
      };
    });
  }

  /**
   * Reads the identity and state of a public issue, for a reference chip:
   * one request, without its rendered body or its comments.
   * @param target - Where it is read.
   * @param number - Its number.
   * @param signal - Bounds the read.
   * @returns The reference and its provider; null when the number is not an issue.
   * @throws GitHostError when the host refuses or cannot be read.
   */
  async issueReference(
    target: PublicRepository,
    number: number,
    signal: AbortSignal,
  ): Promise<(TrackerIssueReference & { provider: 'github' | 'gitlab' }) | null> {
    if (target.provider === 'github') {
      const found = await this.gitHubIssues(target).reference?.(String(number), signal);
      return found == null ? null : { ...found, provider: 'github' };
    }
    const raw = await this.gitLabIssue(target, number, signal);
    return {
      id: String(raw.id),
      key: `#${String(raw.iid)}`,
      title: raw.title,
      url: raw.web_url,
      status: raw.state,
      provider: 'gitlab',
      // GitLab has no "not planned": a closed issue is completed.
      ...(raw.state === 'closed' ? { closedAs: 'completed' as const } : {}),
    };
  }

  /**
   * Issue operations on a public GitHub repository, without a credential.
   * @param target - The repository.
   * @returns The operations; search is refused, a number is read directly.
   */
  private gitHubIssues(target: PublicRepository): IssueTrackerProvider {
    const http = this.gitHub(target.apiUrl);
    const { owner, name } = target.repository;
    const prefix = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    return githubIssues(target.repository, async (_, { search, ...args }) => {
      if (search === true) {
        throw new GitHostError('forbidden', 'Search is not read without a connection');
      }
      const answer = await http.request({
        ...args,
        path: `${prefix}${args.path}`,
        auth: GITHUB_ANONYMOUS_AUTH,
      });
      return answer.body;
    });
  }

  /**
   * Reads a public GitLab issue.
   * @param target - The project.
   * @param number - Its number in the project.
   * @param signal - Bounds the read.
   * @returns GitLab's answer.
   */
  private async gitLabIssue(target: PublicRepository, number: number, signal: AbortSignal) {
    const { owner, name } = target.repository;
    const answer = await this.gitLab(target.apiUrl).request({
      method: 'GET',
      path: `/projects/${encodeURIComponent(`${owner}/${name}`)}/issues/${String(number)}`,
      token: '',
      signal,
    });
    return parseGitLab(GitLabIssueSchema, answer.body, 'issue');
  }

  /**
   * Maps the host's refusals to what the view says, and logs the kind only.
   * @param target - The repository read.
   * @param what - What is read, for the message.
   * @param read - The read.
   * @returns What `read` returned.
   */
  private async answering<T>(
    target: PublicRepository,
    what: string,
    read: () => Promise<T>,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof GitHostError)) throw error;
      this.logger.warn('public read failed', {
        host: target.host,
        provider: target.provider,
        kind: error.kind,
        status: error.status,
      });
      const connect = 'connect the repository in Settings › Source control';
      if (error.kind === 'not_found' || error.kind === 'unauthorized') {
        throw new HttpException(
          `The ${what} was not found, or the repository is private: ${connect}.`,
          HttpStatus.NOT_FOUND,
        );
      }
      if (error.kind === 'rate_limited' || (error.kind === 'forbidden' && error.retryAt !== null)) {
        const at = error.retryAt ?? new Date(Date.now() + 60_000);
        const name = target.provider === 'github' ? 'GitHub' : 'GitLab';
        throw new HttpException(
          `${name}'s limit for reads without a connection is reached: try again at ${at.toISOString().slice(11, 16)} UTC, or ${connect}.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw error;
    }
  }

  private gitHub(apiUrl: string): GitHubHttp {
    let client = this.gitHubClients.get(apiUrl);
    if (client === undefined) {
      client = new GitHubHttp({
        apiUrl,
        userAgent: `${APP_SLUG}-server`,
        redact: (text) => secrets.redact(text),
        // Never wait out the anonymous limit: say when instead.
        maxRetryWaitMs: 0,
      });
      this.gitHubClients.set(apiUrl, client);
    }
    return client;
  }

  private gitLab(origin: string): GitLabHttp {
    let client = this.gitLabClients.get(origin);
    if (client === undefined) {
      client = new GitLabHttp({
        baseUrl: origin,
        userAgent: `${APP_SLUG}-server`,
        redact: (text) => secrets.redact(text),
        maxRetryWaitMs: 0,
      });
      this.gitLabClients.set(origin, client);
    }
    return client;
  }
}

/**
 * Whether a read failed because no connection serves the repository (none
 * on its host or none granted, or none installed on it): the case where a
 * public repository is read without a credential.
 *
 * @param error - What the read threw.
 * @returns True for `not_configured` and a connection not installed there.
 */
export function servedByNoConnection(error: unknown): boolean {
  return error instanceof GitHostError && (error.kind === 'not_configured' || error.notInstalled);
}
