import {
  ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED,
  ArtifactPublicationListSchema,
  ArtifactPublicationSchema,
  ArtifactPublicationSecretSchema,
  CreateArtifactPublicationSchema,
  PolicySettingsSchema,
  PUBLISHED_ARTIFACT_CONTENT_PATH,
  PUBLISHED_ARTIFACT_PATH,
  PublishedArtifactSchema,
  UpdateArtifactPublicationSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../../../test/fixtures/v2/contracts';
import { catalogArtifacts } from '../../../test/fixtures/v2/artifacts/fixtures';
import { account } from '../../../test/fixtures/v2/auth/account';
import { approvalsPolicySettings } from '../../../test/fixtures/v2/merge-approvals/fixtures';
import { team } from '../../../test/fixtures/v2/organizations/data';
import { emptyTierPolicy, tierPolicy } from '../../../test/fixtures/v2/sandbox-resources/data';
import { error, json, noContent } from '../../../test/fixtures/v2/responses';
import { fixtureId, fixtureTime } from '../../../test/fixtures/v2/shared/ids';

/** Public viewer fixture bearer, with no server-side credential. */
export const publicationFixtureToken = 'A'.repeat(43);

const artifact = catalogArtifacts.find(({ name }) => name === 'triage.md');
if (artifact === undefined) throw new Error('Missing triage artifact fixture');

/** The sample link used by the catalog, dialog and list fixtures. */
export const publicationFixture = ArtifactPublicationSchema.parse({
  id: fixtureId(62, 96),
  artifactId: artifact.id,
  sessionId: artifact.sessionId,
  name: artifact.name,
  mediaType: artifact.mediaType,
  size: artifact.size,
  publisherId: account.id,
  publisherName: 'Ada Lovelace',
  audience: 'organization',
  version: 1,
  createdAt: fixtureTime(110),
  publishedAt: fixtureTime(110),
  expiresAt: null,
  revokedAt: null,
  revokedBy: null,
  views: 7,
  lastViewedAt: fixtureTime(116),
  newerArtifactId: fixtureId(62, 90),
});

const sharedPage =
  '<!doctype html><meta charset="utf-8"><style>body{background:#f8f5ee;color:#201f1d;padding:32px;font:16px system-ui}h1{font-size:30px}</style><main><h1>Observation summary</h1><p>Four observations matched the archive. The clearest window started at 06:20.</p></main>';
const published = PublishedArtifactSchema.parse({
  name: 'observation-summary.html',
  mediaType: 'text/html',
  size: sharedPage.length,
  publisherName: 'Ada Lovelace',
  publishedAt: fixtureTime(115),
  version: 2,
});
const listFixture = ArtifactPublicationListSchema.parse({
  publications: [publicationFixture],
  canRevokeAny: true,
  allowAnonymous: true,
});
const policyFixture = PolicySettingsSchema.parse({
  policy: { allowAnonymousArtifactLinks: false },
  instanceDefaults: {},
  affectedProjects: [],
});

declare module '../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    /** Select whether the published snapshot is unavailable or needs a signed-in viewer. */
    publishedArtifactState?: 'missing' | 'organization';
    /** Media type override for a public preview. */
    publishedArtifactMediaType?: string;
    /** Organization policy fixture with anonymous links blocked. */
    publicationPolicy?: boolean;
  }
}

export default {
  samples: [
    { name: 'Published artifact snapshot', schema: PublishedArtifactSchema, value: published },
    {
      name: 'Artifact publication list',
      schema: ArtifactPublicationListSchema,
      value: listFixture,
    },
  ],
  routes: [
    {
      method: 'GET',
      path: /^\/api\/sessions\/([^/]+)\/artifact-publications$/,
      respond: () => json(200, listFixture),
    },
    {
      method: 'POST',
      path: /^\/api\/sessions\/([^/]+)\/artifact-publications$/,
      respond: ({ body }) => {
        const input = CreateArtifactPublicationSchema.parse(body);
        return json(
          201,
          ArtifactPublicationSecretSchema.parse({
            publication: { ...publicationFixture, ...input },
            token: publicationFixtureToken,
          }),
        );
      },
    },
    {
      method: 'PATCH',
      path: /^\/api\/sessions\/([^/]+)\/artifact-publications\/([^/]+)$/,
      respond: ({ body }) =>
        json(
          200,
          ArtifactPublicationSchema.parse({
            ...publicationFixture,
            ...UpdateArtifactPublicationSchema.parse(body),
          }),
        ),
    },
    {
      method: 'POST',
      path: /^\/api\/sessions\/([^/]+)\/artifact-publications\/([^/]+)\/rotate$/,
      respond: () =>
        json(
          200,
          ArtifactPublicationSecretSchema.parse({
            publication: publicationFixture,
            token: 'B'.repeat(43),
          }),
        ),
    },
    {
      method: 'DELETE',
      path: /^\/api\/sessions\/([^/]+)\/artifact-publications\/([^/]+)$/,
      respond: () => noContent(),
    },
    {
      method: 'GET',
      path: PUBLISHED_ARTIFACT_PATH,
      public: true,
      respond: (_request, options) => {
        if (options.publishedArtifactState === 'missing')
          return error(404, 'Not Found', 'Artifact publication not found');
        if (options.publishedArtifactState === 'organization' && !options.authenticated) {
          return json(401, {
            message: 'Sign in to open this artifact',
            code: ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED,
          });
        }
        return json(200, {
          ...published,
          mediaType: options.publishedArtifactMediaType ?? published.mediaType,
        });
      },
    },
    {
      method: 'GET',
      path: PUBLISHED_ARTIFACT_CONTENT_PATH,
      public: true,
      respond: (_request, options) => {
        const contentType = options.publishedArtifactMediaType ?? published.mediaType;
        return {
          status: 200,
          contentType,
          body:
            contentType === 'text/plain'
              ? 'Observation summary'
              : contentType === 'image/svg+xml'
                ? '<svg xmlns="http://www.w3.org/2000/svg"><title>Observation summary</title></svg>'
                : sharedPage,
        };
      },
    },
    {
      method: 'GET',
      path: `/api/organizations/${team.id}/policies`,
      respond: (_request, options) =>
        json(
          200,
          options.sandboxTiers !== undefined
            ? options.sandboxTiers === 'set'
              ? tierPolicy
              : emptyTierPolicy
            : options.approvalsPolicy === true
              ? approvalsPolicySettings
              : options.publicationPolicy
                ? policyFixture
                : {
                    ...policyFixture,
                    policy: {},
                  },
        ),
    },
  ],
} satisfies FixtureContribution;
