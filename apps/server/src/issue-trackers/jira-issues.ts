import { MAX_ISSUE_DOCUMENT_COMMENTS, TrackerIssueSummarySchema } from '@app/protocol';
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

const ISSUE_FIELDS = ['summary', 'status'];
const DETAIL_FIELDS = [
  'description',
  'labels',
  'assignee',
  'reporter',
  'created',
  'updated',
  'comment',
];
const JiraIssue = z.object({
  id: z.string().regex(/^\d+$/),
  key: z.string(),
  fields: z.object({
    summary: z.string(),
    status: z.object({ name: z.string() }).nullish(),
    description: z.unknown().optional(),
  }),
});

const JiraUser = z.object({ displayName: z.string() }).nullish();

/**
 * A label that may go between JQL quotes: the charset of Task Sync labels
 * (letters, digits, spaces and `_ . : / -`), so no quote, backslash or
 * operator can reach the query.
 */
const JQL_LABEL = /^[\p{L}\p{N} _.:/-]{1,64}$/u;

const JiraTransitions = z.object({
  transitions: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string(),
      to: z
        .object({
          name: z.string(),
          statusCategory: z.object({ key: z.string() }).nullish(),
        })
        .nullish(),
    }),
  ),
});

/** The fields of an issue its view shows besides the summary. */
const JiraIssueDetail = z.object({
  fields: z.object({
    labels: z.array(z.string()).nullish(),
    assignee: JiraUser,
    reporter: JiraUser,
    created: z.string().nullish(),
    updated: z.string().nullish(),
    comment: z
      .object({
        total: z.number().int().min(0).optional(),
        comments: z.array(
          z.object({
            id: z.string(),
            author: JiraUser,
            body: z.unknown().optional(),
            created: z.string(),
          }),
        ),
      })
      .nullish(),
  }),
});

/**
 * Jira writes times as `2026-12-19T10:00:00.000+0100`; ISO 8601 needs `+01:00`.
 *
 * @param value - Jira time.
 * @returns ISO 8601 time, or null when it does not parse.
 */
function jiraTime(value: string | null | undefined): string | null {
  if (value == null) return null;
  const time = Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

const AdfNode = z.object({
  type: z.string(),
  text: z.string().optional(),
  attrs: z.object({ text: z.string().optional() }).optional(),
  content: z.array(z.unknown()).optional(),
});

function adfText(document: unknown): string {
  const chunks: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 32) return;
    const node = AdfNode.safeParse(value);
    if (!node.success) return;
    if (node.data.text !== undefined) chunks.push(node.data.text);
    if (node.data.type === 'mention') chunks.push(node.data.attrs?.text ?? '');
    for (const child of node.data.content ?? []) visit(child, depth + 1);
    if (['hardBreak', 'paragraph', 'heading', 'listItem', 'codeBlock'].includes(node.data.type)) {
      chunks.push('\n');
    }
  };
  visit(document, 0);
  return chunks.join('').trim();
}

function jiraComment(text: string) {
  return {
    body: {
      type: 'doc',
      version: 1,
      content: text.split('\n').map((line) => ({
        type: 'paragraph',
        content: /^https?:\/\/\S+$/.test(line)
          ? [{ type: 'text', text: line, marks: [{ type: 'link', attrs: { href: line } }] }]
          : [{ type: 'text', text: line }],
      })),
    },
  };
}

/**
 * Builds a Jira Cloud provider using Basic authentication with an Atlassian API token.
 *
 * @param config - Atlassian site, optional scoped-token cloud id, project and credentials.
 * @returns Operations for that Jira project.
 */
export function jiraIssues(config: {
  site: string;
  cloudId: string | null;
  projectKey: string;
  email: string;
  token: string;
}): IssueTrackerProvider {
  const site = `https://${config.site}`;
  const api =
    config.cloudId === null ? site : `https://api.atlassian.com/ex/jira/${config.cloudId}`;
  const auth = `Basic ${Buffer.from(`${config.email}:${config.token}`).toString('base64')}`;
  const base = `${api}/rest/api/3`;

  const normalize = (raw: z.infer<typeof JiraIssue>): TrackerIssue | null => {
    if (!raw.key.startsWith(`${config.projectKey}-`)) return null;
    return {
      ...TrackerIssueSummarySchema.parse({
        id: raw.id,
        key: raw.key,
        title: raw.fields.summary.slice(0, 1024),
        url: `${site}/browse/${encodeURIComponent(raw.key)}`,
        status: raw.fields.status?.name.slice(0, 100) ?? null,
      }),
      body: adfText(raw.fields.description),
    };
  };

  async function readIssue(
    reference: string,
    fields: string[],
    signal: AbortSignal,
  ): Promise<TrackerIssue | null> {
    try {
      const response = await trackerJson(
        `${base}/issue/${encodeURIComponent(reference)}?fields=${fields.join(',')}`,
        auth,
        signal,
      );
      return normalize(JiraIssue.parse(response));
    } catch (error) {
      if (error instanceof TrackerRequestError && error.status === 404) return null;
      throw error;
    }
  }

  return {
    async search(query, signal) {
      // Keep user text out of the JQL grammar. Look up an exact key separately
      // because referencing a missing issue key can invalidate the whole query.
      const phrase = (query.match(/[\p{L}\p{N}_-]+/gu) ?? []).join(' ');
      if (query !== '' && phrase === '') return [];
      const key = query.toUpperCase();
      const isKey = key.startsWith(`${config.projectKey}-`) && /^[A-Z][A-Z0-9_]*-\d+$/.test(key);
      const search = phrase === '' ? '' : ` AND (text ~ "${phrase}")`;
      const [exact, response] = await Promise.all([
        isKey ? readIssue(key, ISSUE_FIELDS, signal) : null,
        trackerJson(`${base}/search/jql`, auth, signal, {
          method: 'POST',
          body: {
            jql: `project = "${config.projectKey}"${search} ORDER BY updated DESC`,
            fields: ISSUE_FIELDS,
            maxResults: 20,
          },
        }),
      ]);
      const matches = z
        .object({ issues: z.array(JiraIssue) })
        .parse(response)
        .issues.map(normalize)
        .filter((issue) => issue !== null)
        .filter((issue) => issue.id !== exact?.id);
      return (exact === null ? matches : [exact, ...matches]).slice(0, 20).map(issueSummary);
    },
    async detail(id, signal) {
      if (!/^\d+$/.test(id)) return null;
      let raw: unknown;
      try {
        raw = await trackerJson(
          `${base}/issue/${encodeURIComponent(id)}?fields=${[...ISSUE_FIELDS, ...DETAIL_FIELDS].join(',')}`,
          auth,
          signal,
        );
      } catch (error) {
        if (error instanceof TrackerRequestError && error.status === 404) return null;
        throw error;
      }
      const issue = normalize(JiraIssue.parse(raw));
      if (issue === null) return null;
      const { fields } = JiraIssueDetail.parse(raw);
      const comments = (fields.comment?.comments ?? [])
        .slice(0, MAX_ISSUE_DOCUMENT_COMMENTS)
        .flatMap((comment) => {
          const createdAt = jiraTime(comment.created);
          return createdAt === null
            ? []
            : [
                {
                  id: comment.id,
                  author: comment.author?.displayName ?? null,
                  body: adfText(comment.body),
                  createdAt,
                },
              ];
        });
      return {
        ...issue,
        labels: fields.labels ?? [],
        assignees: fields.assignee == null ? [] : [fields.assignee.displayName],
        author: fields.reporter?.displayName ?? null,
        createdAt: jiraTime(fields.created),
        updatedAt: jiraTime(fields.updated),
        comments,
        commentCount: fields.comment?.total ?? null,
      } satisfies TrackerIssueDetail;
    },
    async listLabeled(label, signal) {
      if (!JQL_LABEL.test(label)) throw new Error('Invalid label');
      const response = await trackerJson(`${base}/search/jql`, auth, signal, {
        method: 'POST',
        body: {
          jql: `project = "${config.projectKey}" AND labels = "${label}" AND statusCategory != Done ORDER BY updated DESC`,
          fields: [...ISSUE_FIELDS, 'description', 'labels', 'assignee'],
          maxResults: 50,
        },
      });
      const listed: LabeledTrackerIssue[] = [];
      for (const raw of z.object({ issues: z.array(z.unknown()) }).parse(response).issues) {
        const issue = normalize(JiraIssue.parse(raw));
        if (issue === null) continue;
        const { fields } = JiraIssueDetail.parse(raw);
        listed.push({
          ...issue,
          labels: fields.labels ?? [],
          assignees: fields.assignee == null ? [] : [fields.assignee.displayName],
        });
      }
      return listed;
    },
    async closeIssue(issueId, doneStatus, signal) {
      if (!/^\d+$/.test(issueId)) throw new TrackerRequestError(404);
      const endpoint = `${base}/issue/${encodeURIComponent(issueId)}/transitions`;
      const { transitions } = JiraTransitions.parse(await trackerJson(endpoint, auth, signal));
      const wanted = doneStatus?.toLowerCase() ?? null;
      const transition =
        wanted === null
          ? transitions.find((entry) => entry.to?.statusCategory?.key === 'done')
          : transitions.find(
              (entry) =>
                entry.to?.name.toLowerCase() === wanted || entry.name.toLowerCase() === wanted,
            );
      if (transition === undefined) throw new TrackerRequestError(409);
      await trackerJson(endpoint, auth, signal, {
        method: 'POST',
        body: { transition: { id: transition.id } },
      });
    },
    get(id, signal) {
      if (!/^\d+$/.test(id)) return Promise.resolve(null);
      return readIssue(id, [...ISSUE_FIELDS, 'description'], signal);
    },
    async writeComment(issueId, commentId, text, signal) {
      const endpoint = `${base}/issue/${encodeURIComponent(issueId)}/comment`;
      const body = jiraComment(text);
      const parseId = (response: unknown) => z.object({ id: z.string().min(1) }).parse(response).id;
      if (commentId !== null) {
        try {
          return parseId(
            await trackerJson(`${endpoint}/${encodeURIComponent(commentId)}`, auth, signal, {
              method: 'PUT',
              body,
            }),
          );
        } catch (error) {
          if (!(error instanceof TrackerRequestError) || error.status !== 404) throw error;
        }
      }
      return parseId(await trackerJson(endpoint, auth, signal, { method: 'POST', body }));
    },
  };
}
