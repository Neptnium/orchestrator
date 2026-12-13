import { IdSchema, TrackerIssueSummarySchema } from '@app/protocol';
import { z } from 'zod';
import {
  issueSummary,
  type IssueTrackerProvider,
  type TrackerIssue,
  TrackerRequestError,
  trackerJson,
} from './issue-tracker-provider.js';

const ISSUE_SUMMARY = 'id identifier title url team { id } state { name }';
const LinearIssue = z.object({
  id: IdSchema,
  identifier: z.string(),
  title: z.string(),
  description: z.string().nullish(),
  url: z.string(),
  team: z.object({ id: IdSchema }),
  state: z.object({ name: z.string() }),
});
const SearchResult = z.object({ nodes: z.array(LinearIssue) });
const CommentPayload = z.object({
  success: z.literal(true),
  comment: z.object({ id: IdSchema }),
});

/**
 * Builds a Linear provider using a personal API key and a fixed team.
 *
 * @param config - Linear team UUID and API key.
 * @returns Operations for that Linear team.
 */
export function linearIssues(config: { teamId: string; token: string }): IssueTrackerProvider {
  const gql = async (query: string, variables: Record<string, unknown>, signal: AbortSignal) => {
    const response = await trackerJson('https://api.linear.app/graphql', config.token, signal, {
      method: 'POST',
      body: { query, variables },
    });
    const envelope = z
      .object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() })
      .parse(response);
    if (envelope.errors?.length) {
      throw new TrackerRequestError();
    }
    return envelope.data;
  };

  const normalize = (raw: z.infer<typeof LinearIssue>): TrackerIssue | null => {
    if (raw.team.id !== config.teamId) return null;
    if (new URL(raw.url).origin !== 'https://linear.app') return null;
    return {
      ...TrackerIssueSummarySchema.parse({
        id: raw.id,
        key: raw.identifier,
        title: raw.title.slice(0, 1024),
        url: raw.url,
        status: raw.state.name.slice(0, 100),
      }),
      body: raw.description ?? '',
    };
  };

  return {
    async search(query, signal) {
      const filter = { team: { id: { eq: config.teamId } } };
      const recent = query === '';
      const found = recent
        ? z.object({ issues: SearchResult }).parse(
            await gql(
              `query RecentIssues($filter: IssueFilter!) {
              issues(first: 20, orderBy: updatedAt, filter: $filter) { nodes { ${ISSUE_SUMMARY} } }
            }`,
              { filter },
              signal,
            ),
          ).issues
        : z.object({ searchIssues: SearchResult }).parse(
            await gql(
              `query SearchIssues($term: String!, $teamId: String!) {
              searchIssues(term: $term, first: 20, teamId: $teamId) { nodes { ${ISSUE_SUMMARY} } }
            }`,
              { term: query, teamId: config.teamId },
              signal,
            ),
          ).searchIssues;
      return found.nodes
        .map(normalize)
        .filter((issue) => issue !== null)
        .slice(0, 20)
        .map(issueSummary);
    },
    async get(id, signal) {
      if (!IdSchema.safeParse(id).success) return null;
      const filter = { id: { eq: id }, team: { id: { eq: config.teamId } } };
      const response = await gql(
        `query Issue($filter: IssueFilter!) {
          issues(first: 1, filter: $filter) { nodes { ${ISSUE_SUMMARY} description } }
        }`,
        { filter },
        signal,
      );
      const [issue] = z.object({ issues: SearchResult }).parse(response).issues.nodes;
      return issue === undefined ? null : normalize(issue);
    },
    async writeComment(issueId, commentId, text, signal) {
      const result =
        commentId === null
          ? z
              .object({ commentCreate: CommentPayload })
              .parse(
                await gql(
                  'mutation CreateComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }',
                  { input: { issueId, body: text } },
                  signal,
                ),
              ).commentCreate
          : z
              .object({ commentUpdate: CommentPayload })
              .parse(
                await gql(
                  'mutation UpdateComment($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success comment { id } } }',
                  { id: commentId, input: { body: text } },
                  signal,
                ),
              ).commentUpdate;
      return result.comment.id;
    },
  };
}
