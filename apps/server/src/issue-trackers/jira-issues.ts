import { TrackerIssueSummarySchema } from '@app/protocol';
import { z } from 'zod';
import {
  issueSummary,
  type IssueTrackerProvider,
  type TrackerIssue,
  TrackerRequestError,
  trackerJson,
} from './issue-tracker-provider.js';

const ISSUE_FIELDS = ['summary', 'status'];
const JiraIssue = z.object({
  id: z.string().regex(/^\d+$/),
  key: z.string(),
  fields: z.object({
    summary: z.string(),
    status: z.object({ name: z.string() }).nullish(),
    description: z.unknown().optional(),
  }),
});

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

  return {
    async search(query, signal) {
      // Keep user text out of the JQL grammar. A key search also matches by exact key.
      const phrase = (query.match(/[\p{L}\p{N}_-]+/gu) ?? []).join(' ');
      if (query !== '' && phrase === '') return [];
      const key = /^[a-z][a-z0-9_]*-\d+$/i.test(query) ? `key = "${query}" OR ` : '';
      const search = phrase === '' ? '' : ` AND (${key}text ~ "${phrase}")`;
      const response = await trackerJson(`${base}/search/jql`, auth, signal, {
        method: 'POST',
        body: {
          jql: `project = "${config.projectKey}"${search} ORDER BY updated DESC`,
          fields: ISSUE_FIELDS,
          maxResults: 20,
        },
      });
      return z
        .object({ issues: z.array(JiraIssue) })
        .parse(response)
        .issues.map(normalize)
        .filter((issue) => issue !== null)
        .slice(0, 20)
        .map(issueSummary);
    },
    async get(id, signal) {
      if (!/^\d+$/.test(id)) return null;
      try {
        const response = await trackerJson(
          `${base}/issue/${id}?fields=${[...ISSUE_FIELDS, 'description'].join(',')}`,
          auth,
          signal,
        );
        return normalize(JiraIssue.parse(response));
      } catch (error) {
        if (error instanceof TrackerRequestError && error.status === 404) return null;
        throw error;
      }
    },
    async writeComment(issueId, commentId, text, signal) {
      const endpoint = `${base}/issue/${encodeURIComponent(issueId)}/comment`;
      const response = await trackerJson(
        commentId === null ? endpoint : `${endpoint}/${encodeURIComponent(commentId)}`,
        auth,
        signal,
        { method: commentId === null ? 'POST' : 'PUT', body: jiraComment(text) },
      );
      return z.object({ id: z.string().min(1) }).parse(response).id;
    },
  };
}
