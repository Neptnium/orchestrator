import { z } from 'zod';
import { ArtifactNameSchema } from './artifacts.js';
import { MediaTypeSchema } from './attachments.js';
import { hasDefinedField, IdSchema, TimestampSchema } from './common.js';

/** Accounts allowed to open a live artifact publication. */
export const ArtifactPublicationAudienceSchema = z.enum(['organization', 'anyone']);

/** Audience selected by the publisher. */
export type ArtifactPublicationAudience = z.infer<typeof ArtifactPublicationAudienceSchema>;

/** A publication requires an authenticated viewer before it can be opened. */
export const ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED = 'artifact_publication_sign_in_required';

const statistics = {
  views: z.number().int().nonnegative(),
  lastViewedAt: TimestampSchema.nullable(),
};

const publicMetadata = {
  name: ArtifactNameSchema,
  mediaType: MediaTypeSchema,
  size: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  publishedAt: TimestampSchema,
  publisherName: z.string(),
};

/** The only metadata returned through a publication link. */
export const PublishedArtifactSchema = z.object(publicMetadata);

/** Metadata of the publicly readable snapshot. */
export type PublishedArtifact = z.infer<typeof PublishedArtifactSchema>;

/** Session-scoped management metadata, omitting the credential. */
export const ArtifactPublicationSchema = z.object({
  ...publicMetadata,
  ...statistics,
  id: IdSchema,
  artifactId: IdSchema,
  sessionId: IdSchema,
  publisherId: IdSchema.nullable(),
  audience: ArtifactPublicationAudienceSchema,
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema.nullable(),
  revokedAt: TimestampSchema.nullable(),
  revokedBy: IdSchema.nullable(),
  newerArtifactId: IdSchema.nullable(),
});

/** One publication visible to the session's readers with artifact byte access. */
export type ArtifactPublication = z.infer<typeof ArtifactPublicationSchema>;

/** Session publications and the caller's management and policy information. */
export const ArtifactPublicationListSchema = z.object({
  publications: z.array(ArtifactPublicationSchema),
  canRevokeAny: z.boolean(),
  allowAnonymous: z.boolean(),
});

/** Session publication management state. */
export type ArtifactPublicationList = z.infer<typeof ArtifactPublicationListSchema>;

/** A 32-byte URL-safe bearer issued only on creation and rotation. */
export const ArtifactPublicationTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** The one-time response to creation or rotation. */
export const ArtifactPublicationSecretSchema = z.object({
  publication: ArtifactPublicationSchema,
  token: ArtifactPublicationTokenSchema,
});

/** A newly issued publication credential and its management metadata. */
export type ArtifactPublicationSecret = z.infer<typeof ArtifactPublicationSecretSchema>;

/** Request to publish a session artifact with an audience and optional expiry. */
export const CreateArtifactPublicationSchema = z.strictObject({
  artifactId: IdSchema,
  audience: ArtifactPublicationAudienceSchema,
  expiresAt: TimestampSchema.nullable().default(null),
});

/** A publisher's requested changes to one existing link. */
export const UpdateArtifactPublicationSchema = z
  .strictObject({
    artifactId: IdSchema.optional(),
    audience: ArtifactPublicationAudienceSchema.optional(),
    expiresAt: TimestampSchema.nullable().optional(),
  })
  .refine(hasDefinedField, 'Provide at least one publication change');
