import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';

/** The session or project a share link opens. */
export const ShareLinkResourceSchema = z.object({
  kind: z.enum(['session', 'project']),
  resourceId: IdSchema,
});

/** A session or project identified by a share link. */
export type ShareLinkResource = z.infer<typeof ShareLinkResourceSchema>;

/** The actions a share link grants on the target resource. */
export const ShareLinkRoleSchema = z.enum(['watch', 'write']);

/** Access level granted by a share link. */
export type ShareLinkRole = z.infer<typeof ShareLinkRoleSchema>;

/** Whether the signed-in redeemer must belong to the resource's organization. */
export const ShareLinkScopeSchema = z.enum(['organization', 'instance']);

/** Eligible audience for a share link. */
export type ShareLinkScope = z.infer<typeof ShareLinkScopeSchema>;

/** Input for creating a share link, with a lifetime in hours or no expiry. */
export const CreateShareLinkSchema = z.object({
  role: ShareLinkRoleSchema,
  scope: ShareLinkScopeSchema,
  expiresInHours: z.number().int().positive().max(8760).nullable().default(null),
});

/** Input for creating a project link, which grants Watch access. */
export const CreateProjectShareLinkSchema = CreateShareLinkSchema.extend({
  role: z.literal('watch'),
});

/** The requested settings for a new share link. */
export type CreateShareLink = z.input<typeof CreateShareLinkSchema>;

/** A link that currently grants access to the caller. */
export const ShareLinkGrantSchema = z.object({
  id: IdSchema,
  role: ShareLinkRoleSchema,
});

/** Provenance for an effective share-link grant. */
export type ShareLinkGrant = z.infer<typeof ShareLinkGrantSchema>;

/** A person with active access via a redeemed link. */
export const ShareLinkSubjectSchema = z.object({
  id: IdSchema,
  name: z.string().min(1),
  role: ShareLinkRoleSchema,
});

/** Identity and current role of a link redeemer. */
export type ShareLinkSubject = z.infer<typeof ShareLinkSubjectSchema>;

/** Metadata of an active share link. */
export const ShareLinkSchema = ShareLinkGrantSchema.extend({
  scope: ShareLinkScopeSchema,
  expiresAt: TimestampSchema.nullable(),
  createdAt: TimestampSchema,
  redemptionCount: z.number().int().nonnegative(),
});

/** Metadata visible to link managers. */
export type ShareLink = z.infer<typeof ShareLinkSchema>;

/** Share-link status for a reader, with management details for managers. */
export const ShareLinksSchema = z.object({
  canManage: z.boolean(),
  links: z.array(ShareLinkSchema),
  members: z.array(ShareLinkSubjectSchema),
  via: z.array(ShareLinkGrantSchema),
});

/** Link management details and the viewer's provenance. */
export type ShareLinks = z.infer<typeof ShareLinksSchema>;

/** The URL-safe token returned only when a link is created. */
export const ShareLinkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** Creation response, including the one-time token. */
export const CreatedShareLinkSchema = ShareLinkSchema.extend({ token: ShareLinkTokenSchema });

/** New link metadata and its token. */
export type CreatedShareLink = z.infer<typeof CreatedShareLinkSchema>;

/** API path for exchanging a link token for access. */
export const SHARE_LINK_REDEEM_PATH = '/api/share-links/redeem';

/** Browser route for a link, with its token carried in the fragment. */
export const SHARE_LINK_PAGE_PATH = '/share';

/**
 * Builds the share-link collection path for a resource.
 * @param resource - Project or session.
 * @returns The API path for the collection.
 */
export function shareLinksPath(resource: ShareLinkResource): string {
  return `/api/${resource.kind === 'project' ? 'projects' : 'sessions'}/${resource.resourceId}/share-links`;
}
