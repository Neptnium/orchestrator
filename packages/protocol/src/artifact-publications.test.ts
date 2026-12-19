import { expect, it } from 'vitest';
import {
  ArtifactPublicationTokenSchema,
  CreateArtifactPublicationSchema,
  PublishedArtifactSchema,
  UpdateArtifactPublicationSchema,
} from './artifact-publications.js';
import { OrganizationPolicySchema } from './organization-policies.js';

const artifactId = '00000000-0000-4000-8000-000000000001';

it('validates publication requests and bearer shape', () => {
  expect(CreateArtifactPublicationSchema.parse({ artifactId, audience: 'organization' })).toEqual({
    artifactId,
    audience: 'organization',
    expiresAt: null,
  });
  expect(
    CreateArtifactPublicationSchema.safeParse({ artifactId, audience: 'private' }).success,
  ).toBe(false);
  expect(UpdateArtifactPublicationSchema.safeParse({}).success).toBe(false);
  expect(UpdateArtifactPublicationSchema.parse({ expiresAt: null })).toEqual({ expiresAt: null });
  expect(ArtifactPublicationTokenSchema.safeParse('A'.repeat(43)).success).toBe(true);
  expect(ArtifactPublicationTokenSchema.safeParse('/'.repeat(43)).success).toBe(false);
  expect(OrganizationPolicySchema.parse({ allowAnonymousArtifactLinks: false })).toEqual({
    allowAnonymousArtifactLinks: false,
  });
});

it('limits public metadata to the published snapshot fields', () => {
  const snapshot = {
    name: 'review.html',
    mediaType: 'text/html',
    size: 12,
    version: 1,
    publishedAt: '2026-07-14T08:00:00.000Z',
    publisherName: 'Ada',
  };
  expect(
    PublishedArtifactSchema.parse({
      ...snapshot,
      artifactId,
      sessionId: artifactId,
      token: 'A'.repeat(43),
    }),
  ).toEqual(snapshot);
});
