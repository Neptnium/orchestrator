import { IdSchema, MAX_ISSUE_DOCUMENT_COMMENTS, TrackerIssueSummarySchema } from '@app/protocol';
import { z } from 'zod';
import {
  issueSummary,
  type IssueTrackerProvider,
  type LabeledTrackerIssue,
  type TrackerIssue,
  type TrackerIssueDetail,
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
const LinearName = z.object({ name: z.string() }).nullish();
/** The fields of an issue its view shows besides the summary. */
const LinearIssueDetail = LinearIssue.extend({
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  assignee: LinearName,
  creator: LinearName,
  createdAt: z.string(),
  updatedAt: z.string(),
  comments: z.object({
    nodes: z.array(
      z.object({ id: z.string(), body: z.string(), createdAt: z.string(), user: LinearName }),
    ),
  }),
});
const ISSUE_DETAIL = `${ISSUE_SUMMARY} description labels { nodes { name } } assignee { name } creator { name } createdAt updatedAt comments(first: ${String(MAX_ISSUE_DOCUMENT_COMMENTS)}, orderBy: createdAt) { nodes { id body createdAt user { name } } }`;
const LabeledIssue = LinearIssue.extend({
  labels: z.object({ nodes: z.array(z.object({ name: z.string() })) }),
  assignee: LinearName,
});
const WorkflowStates = z.object({
  workflowStates: z.object({
    nodes: z.array(
      z.object({ id: IdSchema, name: z.string(), type: z.string(), position: z.number() }),
    ),
  }),
});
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
    async detail(id, signal) {
      if (!IdSchema.safeParse(id).success) return null;
      const filter = { id: { eq: id }, team: { id: { eq: config.teamId } } };
      const response = await gql(
        `query IssueDetail($filter: IssueFilter!) {
          issues(first: 1, filter: $filter) { nodes { ${ISSUE_DETAIL} } }
        }`,
        { filter },
        signal,
      );
      const [raw] = z
        .object({ issues: z.object({ nodes: z.array(LinearIssueDetail) }) })
        .parse(response).issues.nodes;
      const issue = raw === undefined ? null : normalize(raw);
      if (raw === undefined || issue === null) return null;
      // Linear sorts by createdAt newest first; the view reads oldest first.
      const comments = [...raw.comments.nodes].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
      return {
        ...issue,
        labels: raw.labels.nodes.map((label) => label.name),
        assignees: raw.assignee == null ? [] : [raw.assignee.name],
        author: raw.creator?.name ?? null,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        comments: comments.map((comment) => ({
          id: comment.id,
          author: comment.user?.name ?? null,
          body: comment.body,
          createdAt: comment.createdAt,
        })),
        commentCount: null,
      } satisfies TrackerIssueDetail;
    },
    async listLabeled(label, signal) {
      // The label is a GraphQL variable: it never becomes query text.
      const filter = {
        team: { id: { eq: config.teamId } },
        labels: { name: { eqIgnoreCase: label } },
        state: { type: { nin: ['completed', 'canceled'] } },
      };
      const response = await gql(
        `query LabeledIssues($filter: IssueFilter!) {
          issues(first: 50, orderBy: updatedAt, filter: $filter) {
            nodes { ${ISSUE_SUMMARY} description labels { nodes { name } } assignee { name } }
          }
        }`,
        { filter },
        signal,
      );
      const listed: LabeledTrackerIssue[] = [];
      for (const raw of z
        .object({ issues: z.object({ nodes: z.array(LabeledIssue) }) })
        .parse(response).issues.nodes) {
        const issue = normalize(raw);
        if (issue === null) continue;
        listed.push({
          ...issue,
          labels: raw.labels.nodes.map((entry) => entry.name),
          assignees: raw.assignee == null ? [] : [raw.assignee.name],
        });
      }
      return listed;
    },
    async closeIssue(issueId, doneStatus, signal) {
      if (!IdSchema.safeParse(issueId).success) throw new TrackerRequestError(404);
      const states = WorkflowStates.parse(
        await gql(
          `query TeamStates($filter: WorkflowStateFilter!) {
            workflowStates(first: 100, filter: $filter) { nodes { id name type position } }
          }`,
          { filter: { team: { id: { eq: config.teamId } } } },
          signal,
        ),
      ).workflowStates.nodes.sort((a, b) => a.position - b.position);
      const wanted = doneStatus?.toLowerCase() ?? null;
      const state =
        wanted === null
          ? states.find((entry) => entry.type === 'completed')
          : states.find((entry) => entry.name.toLowerCase() === wanted);
      if (state === undefined) throw new TrackerRequestError(409);
      const result = await gql(
        'mutation CloseIssue($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }',
        { id: issueId, input: { stateId: state.id } },
        signal,
      );
      z.object({ issueUpdate: z.object({ success: z.literal(true) }) }).parse(result);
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
      if (commentId !== null) {
        try {
          const result = await gql(
            'mutation UpdateComment($id: String!, $input: CommentUpdateInput!) { commentUpdate(id: $id, input: $input) { success comment { id } } }',
            { id: commentId, input: { body: text } },
            signal,
          );
          return z.object({ commentUpdate: CommentPayload }).parse(result).commentUpdate.comment.id;
        } catch (error) {
          if (
            !(error instanceof TrackerRequestError) ||
            (error.status !== undefined && error.status !== 404)
          )
            throw error;
          // Linear uses a GraphQL error for a missing comment as well as a
          // refused edit. Confirm its absence before posting a replacement.
          const filter = { id: { eq: commentId }, issue: { id: { eq: issueId } } };
          const result = await gql(
            `query CommentExists($filter: CommentFilter!) {
              comments(first: 1, filter: $filter, includeArchived: true) { nodes { id } }
            }`,
            { filter },
            signal,
          );
          const response = z
            .object({ comments: z.object({ nodes: z.array(z.object({ id: IdSchema })) }) })
            .parse(result);
          if (response.comments.nodes.length > 0) throw error;
        }
      }
      const result = await gql(
        'mutation CreateComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id } } }',
        { input: { issueId, body: text } },
        signal,
      );
      return z.object({ commentCreate: CommentPayload }).parse(result).commentCreate.comment.id;
    },
  };
}
