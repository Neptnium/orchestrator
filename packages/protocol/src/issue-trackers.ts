import { z } from 'zod';
import { IdSchema } from './common.js';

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
