import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';
import { RenderedMarkdownSchema } from './rendered-markdown.js';

/** A repository issue number or a linked tracker's issue key. */
export const IssueDocumentRefSchema = z
  .string()
  .regex(/^(?:[1-9]\d{0,14}|[A-Z][A-Z0-9_]{0,39}-[1-9]\d{0,14})$/)
  .optional();

/** The supported project issue trackers. */
export const IssueTrackerProviderSchema = z.enum(['github', 'jira', 'linear']);

/** Stable identifier of an issue tracker provider. */
export type IssueTrackerKind = z.infer<typeof IssueTrackerProviderSchema>;

const JiraSiteSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/);
const JiraProjectSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z][A-Z0-9_]{1,39}$/);
const TokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .regex(/^[\x21-\x7e]+$/);

/** Configuration sent to link a tracker or replace its credentials. Tokens are write-only. */
export const PutIssueTrackerRequestSchema = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('github') }).strict(),
  z
    .object({
      provider: z.literal('jira'),
      site: JiraSiteSchema,
      projectKey: JiraProjectSchema,
      cloudId: IdSchema.nullish().transform((value) => value ?? null),
      email: z
        .string()
        .trim()
        .pipe(
          z
            .email()
            .max(254)
            .regex(/^[^:]+$/),
        ),
      token: TokenSchema,
    })
    .strict(),
  z
    .object({
      provider: z.literal('linear'),
      teamId: IdSchema,
      token: TokenSchema,
    })
    .strict(),
]);

/** Input of the project tracker settings mutation. */
export type PutIssueTrackerRequest = z.input<typeof PutIssueTrackerRequestSchema>;

/** Public status of a project link, with only the fields needed to identify its scope. */
export const IssueTrackerSettingsSchema = z.object({
  encryptionAvailable: z.boolean(),
  tracker: z
    .discriminatedUnion('provider', [
      z.object({ id: IdSchema, provider: z.literal('github') }),
      z.object({
        id: IdSchema,
        provider: z.literal('jira'),
        site: JiraSiteSchema,
        projectKey: JiraProjectSchema,
        cloudId: IdSchema.nullable(),
      }),
      z.object({ id: IdSchema, provider: z.literal('linear'), teamId: IdSchema }),
    ])
    .nullable(),
});

/** Public tracker settings for one project. */
export type IssueTrackerSettings = z.infer<typeof IssueTrackerSettingsSchema>;

/** First-page search query for the project composer. */
export const IssueSearchQuerySchema = z.object({ q: z.string().trim().max(120).default('') });

/** Credentials-free HTTPS or HTTP provider URL. */
const IssueUrlSchema = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .pipe(
    z.string().refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password;
    }),
  );

/** One issue shown in the composer. The full body is fetched on session creation. */
export const TrackerIssueSummarySchema = z.object({
  id: z.string().min(1).max(100),
  key: z.string().min(1).max(100),
  title: z.string().trim().min(1).max(1024),
  url: IssueUrlSchema,
  status: z.string().max(100).nullable(),
});

/** Issue summary in the selected project's tracker. */
export type TrackerIssueSummary = z.infer<typeof TrackerIssueSummarySchema>;

/** Search results and the tracker link that produced them. */
export const IssueSearchResultSchema = z.object({
  trackerId: IdSchema,
  issues: z.array(TrackerIssueSummarySchema).max(20),
});

/** Search response for the project composer. */
export type IssueSearchResult = z.infer<typeof IssueSearchResultSchema>;

/** Reference selected from a search result, resolved by the server before creating a session. */
export const SessionIssueSelectionSchema = z.object({
  trackerId: IdSchema,
  issueId: TrackerIssueSummarySchema.shape.id,
});

/** Issue selection sent with session creation. */
export type SessionIssueSelection = z.infer<typeof SessionIssueSelectionSchema>;

/** Most comments a session issue document carries: the oldest ones, in order. */
export const MAX_ISSUE_DOCUMENT_COMMENTS = 50;

/** Longest issue body or comment body kept in a document; longer text is cut. */
export const MAX_ISSUE_DOCUMENT_TEXT = 65_536;

/** One comment of an issue, as its tracker shows it. */
export const TrackerIssueCommentSchema = z.object({
  /** Provider comment id. */
  id: z.string().min(1).max(100),
  /** Display name or login of its author; null when the account is gone. */
  author: z.string().max(200).nullable(),
  /** Plain text or Markdown. */
  body: z.string().max(MAX_ISSUE_DOCUMENT_TEXT),
  /**
   * What the tracker's own rendering resolved in `body` (GitHub only).
   * Absent for the other trackers and from older servers.
   */
  rendered: RenderedMarkdownSchema.optional(),
  /** When it was written. */
  createdAt: TimestampSchema,
});

/** A comment of a session issue document. */
export type TrackerIssueComment = z.infer<typeof TrackerIssueCommentSchema>;

/**
 * The issue a session was started from, read live from its tracker for the
 * session's issue view (`GET /api/sessions/:id/issue`): its summary, body,
 * labels, assignees and first comments.
 */
export const SessionIssueDocumentSchema = TrackerIssueSummarySchema.extend({
  /**
   * Tracker kind, for the provider link's label; `gitlab` for an issue of a
   * public GitLab project read without a connection.
   */
  provider: z.enum([...IssueTrackerProviderSchema.options, 'gitlab']),
  /** Plain text or Markdown description, cut at {@link MAX_ISSUE_DOCUMENT_TEXT}. */
  body: z.string().max(MAX_ISSUE_DOCUMENT_TEXT),
  /**
   * What the tracker's own rendering resolved in `body` (GitHub only).
   * Absent for the other trackers and from older servers.
   */
  rendered: RenderedMarkdownSchema.optional(),
  /** Label names. */
  labels: z.array(z.string().max(100)).max(50),
  /** Display names or logins of the assignees. */
  assignees: z.array(z.string().max(200)).max(20),
  /** Who opened it; null when unknown. */
  author: z.string().max(200).nullable(),
  /** When it was opened; null when the tracker does not say. */
  createdAt: TimestampSchema.nullable(),
  /** Last change; null when the tracker does not say. */
  updatedAt: TimestampSchema.nullable(),
  /** Oldest comments first, at most {@link MAX_ISSUE_DOCUMENT_COMMENTS}. */
  comments: z.array(TrackerIssueCommentSchema).max(MAX_ISSUE_DOCUMENT_COMMENTS),
  /** Comments the tracker has in all; null when it does not say. */
  commentCount: z.int().min(0).nullable(),
  /**
   * How a closed GitHub or GitLab issue was closed, for its icon and colour:
   * `completed` (purple) or `not_planned` (grey). Optional: absent when open,
   * for other trackers and from older servers.
   */
  closedAs: z.enum(['completed', 'not_planned']).optional(),
  /**
   * True when no source control connection serves the repository and the
   * server read it anonymously, as anyone may read a public repository: the
   * view is read-only (no comment, review or merge). Absent otherwise, and
   * from older servers.
   */
  publicRead: z.literal(true).optional(),
  /** When the server read it from the tracker (reads are cached briefly). */
  readAt: TimestampSchema,
});

/** Issue view of a session. */
export type SessionIssueDocument = z.infer<typeof SessionIssueDocumentSchema>;

/**
 * Most issues one reference lookup resolves
 * (`GET /api/sessions/:id/issues/lookup`): also the most references of one
 * text whose chip is resolved when the text is shown.
 */
export const MAX_ISSUE_REFERENCE_LOOKUPS = 30;

/**
 * What a reference chip shows of an issue: its identity and state, and
 * nothing a chip does not draw (no body, no comments).
 */
export const IssueReferenceSchema = TrackerIssueSummarySchema.extend({
  /** Tracker kind; `gitlab` for an issue of a public GitLab project read without a connection. */
  provider: z.enum([...IssueTrackerProviderSchema.options, 'gitlab']),
  /** How a closed GitHub or GitLab issue was closed; absent when open or unknown. */
  closedAs: z.enum(['completed', 'not_planned']).optional(),
});

/** Identity and state of a referenced issue. */
export type IssueReference = z.infer<typeof IssueReferenceSchema>;

/**
 * Query field `ref` of the reference lookup, once or repeated: repository
 * issue numbers and linked tracker keys, at most
 * {@link MAX_ISSUE_REFERENCE_LOOKUPS}.
 */
export const IssueReferenceRefsSchema = z.preprocess(
  (value) => (typeof value === 'string' ? [value] : value),
  z.array(IssueDocumentRefSchema.unwrap()).min(1).max(MAX_ISSUE_REFERENCE_LOOKUPS),
);

/** Results of the reference lookup, in request order; null for an issue that is absent or not readable. */
export const IssueReferenceLookupSchema = z
  .array(IssueReferenceSchema.nullable())
  .max(MAX_ISSUE_REFERENCE_LOOKUPS);

/** Results of the reference lookup. */
export type IssueReferenceLookup = z.infer<typeof IssueReferenceLookupSchema>;
