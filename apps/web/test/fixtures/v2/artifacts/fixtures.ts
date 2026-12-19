import {
  ARTIFACT_CATALOG_PATH,
  ARTIFACT_THREAD_CHANGED,
  ArtifactCatalogPageSchema,
  ArtifactCatalogQuerySchema,
  ArtifactCommentsSchema,
  ArtifactSchema,
  CommandAcceptedSchema,
  type ArtifactComments,
  CatalogArtifactSchema,
  type CatalogArtifact,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import { assets } from '../automations/data.ts';
import type { FixtureContribution } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { archivedPersonalSession } from '../projects/archive-data.ts';
import { workerBySlug } from '../shared/sessions.ts';

const elf = workerBySlug('elf-run').summary;
const trails = workerBySlug('star-trails').summary;
const radar = workerBySlug('speed-trap').summary;
const labels = new Map([elf, trails, radar].map(({ id, title, name }) => [id, title ?? name]));

/** Catalog fixtures spanning organizations' projects, personal sessions and preview formats. */
export const catalogArtifacts = assets.map((asset) => {
  const personal = asset.name === 'repro-steps.txt';
  const weather = asset.sessionId === radar.id;
  return CatalogArtifactSchema.parse({
    ...asset,
    sessionId: personal ? archivedPersonalSession.id : weather ? fixtureId(6, 90) : asset.sessionId,
    sessionName: personal
      ? archivedPersonalSession.title
      : (labels.get(asset.sessionId) ?? 'Review evidence'),
    projectId: personal ? null : weather ? fixtureId(5, 90) : asset.projectId,
    projectName: personal ? null : weather ? 'Weather archive' : project.name,
  });
});

const triage = catalogArtifacts.find(({ name }) => name === 'triage.md')!;
const newestTriage = CatalogArtifactSchema.parse({
  ...triage,
  id: fixtureId(62, 90),
  createdAt: fixtureTime(140),
});

const emptyComments = ArtifactCommentsSchema.parse({
  threads: [],
  newerArtifactId: null,
  canModerate: false,
  canSend: false,
});

/** Example comments on a previous version of the triage notes. */
export const triageComments = ArtifactCommentsSchema.parse({
  ...emptyComments,
  newerArtifactId: newestTriage.id,
  canModerate: true,
  canSend: true,
  threads: [
    {
      id: fixtureId(62, 91),
      anchor: {
        kind: 'lines',
        start: 3,
        end: 3,
        quote: '- Compare frames with the weather archive.',
      },
      resolvedAt: null,
      sent: null,
      comments: [
        {
          id: fixtureId(62, 92),
          author: { id: account.id, name: 'Ada Lovelace' },
          body: 'Could you include the timestamps for the archived frames?',
          createdAt: fixtureTime(125),
          editedAt: null,
          deleted: false,
        },
        {
          id: fixtureId(62, 93),
          author: { id: fixtureId(62, 94), name: 'Grace Hopper' },
          body: 'The 06:20 composite has the clearest view.',
          createdAt: fixtureTime(126),
          editedAt: null,
          deleted: false,
        },
      ],
    },
  ],
});

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Artifact rows returned by the catalog, with the default gallery when omitted. */
    catalogArtifacts?: CatalogArtifact[];
    /** Simulate a catalog request failing. */
    catalogStatus?: 'error';
    /** Comment data for the triage preview, or an error response. */
    artifactComments?: ArtifactComments | 'error';
    /** Simulate a thread changing between preview and send. */
    artifactSendStatus?: 'changed';
  }
}

const radarImage = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">
  <rect width="480" height="270" fill="#141e2e"/>
  <path d="M0 55h480M0 110h480M0 165h480M0 220h480M90 0v270M190 0v270M290 0v270M390 0v270" fill="none" stroke="#394a60"/>
  <g fill="#4d6191" stroke="#7d94c3" stroke-width="2">
    <path d="M93 50l42-22 44 14 29 34-24 24-37-4-34-10z"/>
    <path d="M118 160l37-26 57 16 31-31 44 5 54 28 26 40-45 21-43-15-49 14-50-14z"/>
  </g>
  <g fill="#64a893"><path d="M145 162l52-2 48-21 52 15 26 30-42 9-45-14-42 18z"/><path d="M125 54l30-8 26 14-8 19-33-4z"/></g>
  <path d="M203 176l45-26 40 14 8 14-44-4-29 12z" fill="#e1c174"/>
  <text x="20" y="249" fill="#bccce1" font-family="monospace" font-size="12">RADAR COMPOSITE · 06:20 UTC</text>
</svg>`;

const reflectionImage = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">
  <rect width="480" height="270" fill="#2a2033"/>
  <rect y="154" width="480" height="116" fill="#1e2839"/>
  <circle cx="340" cy="93" r="36" fill="#e7b99d"/>
  <path d="M0 142l80-30 52 17 111-51 108 64 129-35v56H0z" fill="#403757"/>
  <path d="M0 161l136-27 119 27 99-26 126 23v32H0z" fill="#41445d"/>
  <path d="M312 177h57m-75 22h84m-104 18h83m-39 16h47" stroke="#a57e86" stroke-width="3"/>
</svg>`;

function cursor(artifact: CatalogArtifact) {
  return `${artifact.createdAt},${artifact.id}`;
}

export default {
  samples: [
    {
      name: 'Artifact threads on an earlier version',
      schema: ArtifactCommentsSchema,
      value: triageComments,
    },
    { name: 'Empty artifact comments', schema: ArtifactCommentsSchema, value: emptyComments },
    {
      name: 'Artifact gallery',
      schema: ArtifactCatalogPageSchema,
      value: { artifacts: catalogArtifacts, nextCursor: null },
    },
    {
      name: 'Empty artifact catalog',
      schema: ArtifactCatalogPageSchema,
      value: { artifacts: [], nextCursor: null },
    },
  ],
  routes: [
    {
      method: 'GET',
      path: ARTIFACT_CATALOG_PATH,
      respond: ({ searchParams }, options) => {
        if (options.catalogStatus === 'error')
          return error(503, 'Unavailable', 'Couldn’t load artifacts.');
        const { projectId, sessionId, mediaType, name, before, limit } =
          ArtifactCatalogQuerySchema.parse(Object.fromEntries(searchParams));
        const rows = (options.catalogArtifacts ?? catalogArtifacts).filter(
          (artifact) =>
            (projectId === undefined || (artifact.projectId ?? 'none') === projectId) &&
            (sessionId === undefined || artifact.sessionId === sessionId) &&
            (name === undefined || artifact.name.toLowerCase().includes(name.toLowerCase())) &&
            (mediaType === undefined ||
              (mediaType.endsWith('/*')
                ? artifact.mediaType.startsWith(mediaType.slice(0, -1))
                : artifact.mediaType === mediaType)),
        );
        const start =
          before === undefined ? 0 : rows.findIndex((artifact) => cursor(artifact) === before) + 1;
        const artifacts = rows.slice(start, start + limit);
        const last = artifacts.at(-1);
        return json(200, {
          artifacts,
          nextCursor: last !== undefined && start + limit < rows.length ? cursor(last) : null,
        });
      },
    },
    {
      method: 'GET',
      path: /^\/api\/artifacts\/([^/]+)\/comments$/,
      respond: (_request, options, [, id]) => {
        if (options.artifactComments === 'error')
          return error(503, 'Unavailable', 'Couldn’t load comments.');
        return json(
          200,
          id === triage.id ? (options.artifactComments ?? triageComments) : emptyComments,
        );
      },
    },
    {
      method: 'GET',
      path: /^\/api\/artifacts\/([^/]+)$/,
      respond: (_request, _options, [, id]) => {
        const artifact = [...catalogArtifacts, newestTriage].find((row) => row.id === id);
        return artifact
          ? json(200, ArtifactSchema.parse(artifact))
          : error(404, 'Not Found', 'Artifact not found');
      },
    },
    {
      method: 'POST',
      path: /^\/api\/artifacts\/([^/]+)\/comments\/([^/]+)\/send$/,
      respond: (_request, options) =>
        options.artifactSendStatus === 'changed'
          ? json(409, {
              code: ARTIFACT_THREAD_CHANGED,
              message: 'The thread changed. Refresh the preview before sending.',
            })
          : json(202, CommandAcceptedSchema.parse({ commandId: fixtureId(62, 95) })),
    },
    {
      method: 'GET',
      path: /^\/api\/artifacts\/([^/]+)\/content$/,
      respond: (_request, _options, [, id]) => {
        const artifact = [...catalogArtifacts, newestTriage].find((row) => row.id === id);
        if (!artifact) return error(404, 'Not Found', 'Artifact not found');
        if (artifact.mediaType.startsWith('image/')) {
          return {
            status: 200,
            contentType: 'image/svg+xml',
            body: artifact.name.startsWith('radar') ? radarImage : reflectionImage,
          };
        }
        return {
          status: 200,
          contentType: artifact.mediaType,
          body:
            artifact.mediaType === 'text/html'
              ? '<article><h1>Star trails report</h1><p>Four observations matched.</p></article>'
              : '# Triage notes\n\n- Compare frames with the weather archive.\n- Record the final sample in the session.',
        };
      },
    },
  ],
} satisfies FixtureContribution;
