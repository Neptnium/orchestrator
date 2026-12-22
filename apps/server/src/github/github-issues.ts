import { MAX_ISSUE_DOCUMENT_COMMENTS, TrackerIssueSummarySchema } from '@app/protocol';
import { z } from 'zod';
import { GitHostError, type RepositoryRef } from '../git-host/git-host-provider.js';
import {
  issueSummary,
  type IssueTrackerProvider,
  type LabeledTrackerIssue,
  type TrackerIssue,
  type TrackerIssueDetail,
} from '../issue-trackers/issue-tracker-provider.js';
import type { GitHubRequest } from './github-http.js';
import { GITHUB_FULL_MEDIA_TYPE, renderedMarkdownOf } from './github-rendered-markdown.js';
import type { GitHubPermissions } from './github-installation-tokens.js';

const IssueReference = /^([1-9]\d{0,14}):([1-9]\d{0,15})$/;

const GitHubIssue = z.object({
  id: z.number().int().positive(),
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string(),
  state: z.enum(['open', 'closed']),
  body: z.string().nullish(),
  /** GitHub's rendering of `body`, with the `full+json` media type only. */
  body_html: z.string().nullish(),
  pull_request: z.unknown().optional(),
});

const GitHubUser = z.object({ login: z.string() }).nullish();

/** The fields of an issue its view shows besides the summary. */
const GitHubIssueDetail = z.object({
  user: GitHubUser,
  labels: z.array(z.union([z.string(), z.object({ name: z.string().nullish() })])).default([]),
  assignees: z.array(z.object({ login: z.string() })).nullish(),
  comments: z.number().int().min(0).optional(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  /** Why it was closed: `completed`, `not_planned`, `reopened` or `duplicate`. */
  state_reason: z.string().nullish(),
});

const GitHubComment = z.object({
  id: z.number().int().positive(),
  user: GitHubUser,
  body: z.string().nullish(),
  body_html: z.string().nullish(),
  created_at: z.string(),
});

/**
 * Builds issue operations on the GitHub App client's authenticated transport.
 *
 * @param repository - Repository the installation token is scoped to.
 * @param request - The transport, with a specific Issues permission per call.
 * @returns Operations for that repository's issues.
 */
export function githubIssues(
  repository: RepositoryRef,
  request: (
    permissions: GitHubPermissions,
    args: Omit<GitHubRequest, 'auth'> & { search?: boolean },
  ) => Promise<unknown>,
): IssueTrackerProvider {
  const normalize = (raw: z.infer<typeof GitHubIssue>): TrackerIssue | null => {
    if (raw.pull_request !== undefined) return null;
    const url = new URL(raw.html_url);
    const path = `/${repository.owner}/${repository.name}/issues/${String(raw.number)}`;
    if (url.pathname.toLowerCase() !== path.toLowerCase()) return null;
    return {
      ...TrackerIssueSummarySchema.parse({
        id: `${String(raw.number)}:${String(raw.id)}`,
        key: `#${String(raw.number)}`,
        title: raw.title.slice(0, 1024),
        url: raw.html_url,
        status: raw.state,
      }),
      body: raw.body ?? '',
    };
  };

  // One issue by its number, in the default representation: one request, validated from the cache.
  const readByNumber = async (number: string, signal: AbortSignal): Promise<unknown> => {
    try {
      return await request(
        { issues: 'read' },
        { method: 'GET', path: `/issues/${number}`, signal },
      );
    } catch (error) {
      if (error instanceof GitHostError && error.kind === 'not_found' && !error.notInstalled)
        return null;
      throw error;
    }
  };

  const getByNumber: IssueTrackerProvider['get'] = async (number, signal) => {
    const result = await readByNumber(number, signal);
    return result === null ? null : normalize(GitHubIssue.parse(result));
  };

  const reference: NonNullable<IssueTrackerProvider['reference']> = async (ref, signal) => {
    if (!/^[1-9]\d{0,14}$/.test(ref)) return null;
    const raw = await readByNumber(ref, signal);
    if (raw === null) return null;
    const issue = normalize(GitHubIssue.parse(raw));
    if (issue === null) return null;
    const { state_reason: reason } = GitHubIssueDetail.parse(raw);
    return {
      ...issueSummary(issue),
      ...(issue.status === 'closed'
        ? { closedAs: reason === 'not_planned' ? 'not_planned' : 'completed' }
        : {}),
    };
  };

  /**
   * The view's reads ask for GitHub's rendering too (`body_html`: where it
   * serves each image from, which texts it linked), and anew each time: a
   * signed image address of a private repository lasts five minutes, less
   * than a cached answer could be confirmed for.
   */
  const full = { accept: GITHUB_FULL_MEDIA_TYPE, conditional: false } as const;

  const detail: NonNullable<IssueTrackerProvider['detail']> = async (id, signal) => {
    const match = IssueReference.exec(id);
    if (match?.[1] === undefined) return null;
    let raw: unknown;
    try {
      raw = await request(
        { issues: 'read' },
        { method: 'GET', path: `/issues/${match[1]}`, ...full, signal },
      );
    } catch (error) {
      if (error instanceof GitHostError && error.kind === 'not_found' && !error.notInstalled)
        return null;
      throw error;
    }
    const parsed = GitHubIssue.parse(raw);
    const issue = normalize(parsed);
    if (issue?.id !== id) return null;
    const origin = new URL(parsed.html_url).origin;
    const extra = GitHubIssueDetail.parse(raw);
    const comments =
      extra.comments === 0
        ? []
        : z.array(GitHubComment).parse(
            await request(
              { issues: 'read' },
              {
                method: 'GET',
                path: `/issues/${match[1]}/comments`,
                query: { per_page: MAX_ISSUE_DOCUMENT_COMMENTS },
                ...full,
                signal,
              },
            ),
          );
    const rendered = renderedMarkdownOf(parsed.body_html, issue.body, origin);
    return {
      ...issue,
      ...(rendered === undefined ? {} : { rendered }),
      labels: extra.labels
        .map((label) => (typeof label === 'string' ? label : (label.name ?? '')))
        .filter((name) => name !== ''),
      assignees: (extra.assignees ?? []).map((user) => user.login),
      author: extra.user?.login ?? null,
      createdAt: extra.created_at ?? null,
      updatedAt: extra.updated_at ?? null,
      comments: comments.slice(0, MAX_ISSUE_DOCUMENT_COMMENTS).map((comment) => {
        const resolved = renderedMarkdownOf(comment.body_html, comment.body ?? '', origin);
        return {
          id: String(comment.id),
          author: comment.user?.login ?? null,
          body: comment.body ?? '',
          ...(resolved === undefined ? {} : { rendered: resolved }),
          createdAt: comment.created_at,
        };
      }),
      commentCount: extra.comments ?? null,
      // GitHub draws a closed issue as completed unless it was closed as not planned.
      ...(issue.status === 'closed'
        ? { closedAs: extra.state_reason === 'not_planned' ? 'not_planned' : 'completed' }
        : {}),
    } satisfies TrackerIssueDetail;
  };

  return {
    detail,
    reference,
    async get(id, signal) {
      const match = IssueReference.exec(id);
      if (match?.[1] === undefined) return null;
      const issue = await getByNumber(match[1], signal);
      return issue?.id === id ? issue : null;
    },
    async search(query, signal) {
      if (/^#?[1-9]\d{0,14}$/.test(query)) {
        const issue = await getByNumber(query.replace(/^#/, ''), signal);
        return issue === null ? [] : [issueSummary(issue)];
      }
      const words = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];
      if (query !== '' && words.length === 0) return [];
      const match = query === '' ? 'state:open' : words.map((word) => `"${word}"`).join(' ');
      const response = await request(
        { issues: 'read' },
        {
          method: 'GET',
          path: '/search/issues',
          search: true,
          query: {
            q: `repo:${repository.owner}/${repository.name} is:issue ${match}`,
            sort: 'updated',
            per_page: 20,
          },
          signal,
        },
      );
      return z
        .object({ items: z.array(GitHubIssue) })
        .parse(response)
        .items.map(normalize)
        .filter((issue) => issue !== null)
        .slice(0, 20)
        .map(issueSummary);
    },
    async listLabeled(label, signal) {
      const response = await request(
        { issues: 'read' },
        {
          method: 'GET',
          path: '/issues',
          query: { labels: label, state: 'open', sort: 'updated', per_page: 50 },
          signal,
        },
      );
      const listed: LabeledTrackerIssue[] = [];
      for (const raw of z.array(z.unknown()).parse(response)) {
        const issue = normalize(GitHubIssue.parse(raw));
        if (issue === null) continue;
        const extra = GitHubIssueDetail.parse(raw);
        listed.push({
          ...issue,
          labels: extra.labels
            .map((entry) => (typeof entry === 'string' ? entry : (entry.name ?? '')))
            .filter((name) => name !== ''),
          assignees: (extra.assignees ?? []).map((user) => user.login),
        });
      }
      return listed;
    },
    async closeIssue(issueId, _doneStatus, signal) {
      const number = IssueReference.exec(issueId)?.[1];
      if (number === undefined)
        throw new GitHostError('validation', 'Invalid GitHub issue reference');
      await request(
        { issues: 'write' },
        {
          method: 'PATCH',
          path: `/issues/${number}`,
          body: { state: 'closed', state_reason: 'completed' },
          signal,
        },
      );
    },
    async writeComment(issueId, commentId, text, signal) {
      const number = IssueReference.exec(issueId)?.[1];
      if (number === undefined)
        throw new GitHostError('validation', 'Invalid GitHub issue reference');
      const parseId = (result: unknown) =>
        String(z.object({ id: z.number().int().positive() }).parse(result).id);
      const body = { body: text };
      if (commentId !== null) {
        try {
          return parseId(
            await request(
              { issues: 'write' },
              {
                method: 'PATCH',
                path: `/issues/comments/${encodeURIComponent(commentId)}`,
                body,
                signal,
              },
            ),
          );
        } catch (error) {
          if (
            !(error instanceof GitHostError) ||
            error.kind !== 'not_found' ||
            error.notInstalled
          ) {
            throw error;
          }
        }
      }
      return parseId(
        await request(
          { issues: 'write' },
          {
            method: 'POST',
            path: `/issues/${number}/comments`,
            body,
            signal,
          },
        ),
      );
    },
  };
}
