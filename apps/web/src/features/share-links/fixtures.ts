import {
  CreateProjectShareLinkSchema,
  CreateShareLinkSchema,
  CreatedShareLinkSchema,
  SHARE_LINK_REDEEM_PATH,
  ShareLinkResourceSchema,
  ShareLinkSchema,
  SessionDetailSchema,
  ShareLinksSchema,
  parseSessionEvent,
  type ShareLink,
  type ShareLinkResource,
  type ShareLinks,
} from '@app/protocol';
import type { FixtureContribution } from '../../../test/fixtures/v2/contracts';
import { error, json, noContent } from '../../../test/fixtures/v2/responses';
import { account } from '../../../test/fixtures/v2/auth/account';
import { sharedSessionPath } from '../../../test/fixtures/v2/session/people';
import { sessionPresenceFixture } from '../../../test/fixtures/v2/session/presence/data';
import { fixtureId } from '../../../test/fixtures/v2/shared/ids';
import { project } from '../../../test/fixtures/v2/shared/project';
import {
  sessionDetail,
  sessionEvents,
  workerBySlug,
} from '../../../test/fixtures/v2/shared/sessions';

declare module '../../../test/fixtures/v2/contracts' {
  interface MockApiOptions {
    shareLinkFixture?: 'active' | 'empty' | 'unavailable' | 'link-reader';
    shareLinkTarget?: ShareLinkResource;
    shareLinkCreated?: ShareLink;
    shareLinkRevoked?: string;
  }
}

/** Fixture-only credential for testing the browser's one-time copy and redeem flows. */
export const shareLinkFixtureToken = 'fixture-link-'.padEnd(43, 'A');

/** Metadata of the link that appears in the active list after it is created. */
export const createdLink = CreatedShareLinkSchema.parse({
  id: fixtureId(95, 1),
  role: 'write',
  scope: 'instance',
  createdAt: '2026-06-08T10:00:00Z',
  expiresAt: null,
  token: shareLinkFixtureToken,
  redemptionCount: 0,
});

/** A project-backed session that the fixture account owns. */
export const sharedLinkSessionPath = sharedSessionPath('owner');

/** Default resource opened by the redeem fixture. */
export const sharedLinkSession = ShareLinkResourceSchema.parse({
  kind: 'session',
  resourceId: sharedLinkSessionPath.split('/').at(-1),
});

const writerSessionId = fixtureId(95, 4);
const pendingPermission = workerBySlug('toy-debug-port');
const writerOwner = { id: fixtureId(95, 5), name: 'Session owner' };
const writerStatus = SessionDetailSchema.parse({
  ...sessionDetail(pendingPermission),
  id: writerSessionId,
  ownerId: writerOwner.id,
  canWrite: false,
  canPrompt: true,
  accountSwitchable: true,
  supportsPromptQueueManagement: true,
  writeDeniedReason: 'not_collaborator',
  people: {
    owner: writerOwner,
    collaborators: [],
    canManage: false,
    linkOnly: true,
    readAccess: [],
  },
});
const writerEvents = sessionEvents(pendingPermission);
const queuedEvents = ['Check the input validation', 'Run the session tests'].map((text, index) =>
  parseSessionEvent({
    type: 'user.message',
    seq: (writerEvents.at(-1)?.seq ?? 0) + index + 1,
    ts: writerStatus.updatedAt,
    payload: { text, commandId: fixtureId(95, 10 + index), authorId: account.id },
  }),
);

/** A session visible to a Write-link reader while its agent awaits approval. */
export const linkWriterPath = `/sessions/${writerSessionId}`;

/** The shared session and its history, including a pending permission request. */
export const linkWriterStream = {
  status: writerStatus,
  events: [...writerEvents, ...queuedEvents],
};

const writerApi = `/api${linkWriterPath}`;

const activeLink = {
  id: fixtureId(95, 2),
  role: 'watch',
  scope: 'organization',
  createdAt: '2026-06-08T10:00:00Z',
  expiresAt: '2027-06-15T10:00:00Z',
  redemptionCount: 3,
} as const;

const activeSharing = ShareLinksSchema.parse({
  canManage: true,
  links: [activeLink],
  members: [{ id: fixtureId(95, 3), name: 'Taylor Kim', role: 'watch' }],
  via: [],
});
const viewerSharing = ShareLinksSchema.parse({
  canManage: false,
  links: [],
  members: [],
  via: [],
});
const emptySharing: ShareLinks = { ...activeSharing, links: [], members: [] };

export default {
  routes: [
    {
      method: 'GET',
      path: `${writerApi}/presence`,
      respond: () => json(200, sessionPresenceFixture('available')),
    },
    {
      method: 'POST',
      path: `${writerApi}/prompts`,
      respond: () => json(202, { commandId: fixtureId(95, 12), mayBeCancelledOnStop: true }),
    },
    {
      method: 'GET',
      path: /^\/api\/(sessions|projects)\/([^/]+)\/share-links$/,
      respond: (_request, options, [, kind, id]) => {
        if (options.shareLinkFixture === 'link-reader') {
          const link = id === writerSessionId ? createdLink : activeLink;
          return json(200, {
            ...viewerSharing,
            via: [{ id: link.id, role: link.role }],
          });
        }
        if (options.shareLinkFixture === undefined || options.shareLinkFixture === 'unavailable') {
          return json(200, viewerSharing);
        }
        const sharing = options.shareLinkFixture === 'empty' ? emptySharing : activeSharing;
        const links = [
          ...(options.shareLinkCreated === undefined ? [] : [options.shareLinkCreated]),
          ...sharing.links,
        ].filter(({ id }) => id !== options.shareLinkRevoked);
        return json(200, {
          ...sharing,
          links,
          members: kind === 'projects' && id === project.id ? sharing.members : [],
        });
      },
    },
    {
      method: 'POST',
      path: /^\/api\/(sessions|projects)\/[^/]+\/share-links$/,
      respond: ({ body }, _options, [, kind]) => {
        const input = (
          kind === 'projects' ? CreateProjectShareLinkSchema : CreateShareLinkSchema
        ).parse(body);
        const expiresAt =
          input.expiresInHours === null
            ? null
            : new Date(
                Date.parse(createdLink.createdAt) + input.expiresInHours * 3_600_000,
              ).toISOString();
        return json(201, { ...createdLink, role: input.role, scope: input.scope, expiresAt });
      },
      update: (response) => ({
        shareLinkCreated: ShareLinkSchema.parse(JSON.parse(response.body)),
      }),
    },
    {
      method: 'DELETE',
      path: /^\/api\/(sessions|projects)\/[^/]+\/share-links\/[^/]+$/,
      respond: () => noContent(),
      update: (_response, request) => ({ shareLinkRevoked: request.pathname.split('/').at(-1) }),
    },
    {
      method: 'POST',
      path: SHARE_LINK_REDEEM_PATH,
      respond: (_request, options) =>
        options.shareLinkFixture === 'unavailable'
          ? error(404, 'Not Found', 'Share link is unavailable')
          : json(200, options.shareLinkTarget ?? sharedLinkSession),
    },
  ],
  eventStreams: ({ shareLinkFixture }) =>
    shareLinkFixture === 'link-reader'
      ? { [`${writerApi}/presence/stream`]: [{ event: 'refresh', data: {} }] }
      : {},
  sessionStreams: () => ({ [writerSessionId]: linkWriterStream }),
  samples: [
    { name: 'active share links', schema: ShareLinksSchema, value: activeSharing },
    { name: 'empty share links', schema: ShareLinksSchema, value: emptySharing },
    { name: 'share link viewer', schema: ShareLinksSchema, value: viewerSharing },
    { name: 'created share link', schema: CreatedShareLinkSchema, value: createdLink },
    {
      name: 'session visible through a Write link',
      schema: SessionDetailSchema,
      value: writerStatus,
    },
  ],
} satisfies FixtureContribution;
