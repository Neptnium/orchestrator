import {
  ContextDocumentInputSchema,
  ContextDocumentUpdateSchema,
  ContextRestoreSchema,
  utf8Bytes,
  type ContextDocument,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions, MockResponse } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { project } from '../shared/project.ts';
import { contextDocument, contextDocuments, contextSamples, contextVersions } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The documents the server holds; the samples by default. */
    contextDocuments?: ContextDocument[];
    /** `error`: the list fails. */
    contextState?: 'error';
  }
}

const list = /^\/api\/organizations\/[^/]+\/context$/;
const one = /^\/api\/organizations\/[^/]+\/context\/([^/]+)$/;
const versions = /^\/api\/organizations\/[^/]+\/context\/([^/]+)\/versions$/;
const version = /^\/api\/organizations\/[^/]+\/context\/([^/]+)\/versions\/(\d+)$/;
const restore = /^\/api\/organizations\/[^/]+\/context\/([^/]+)\/restore$/;

function documents(options: Readonly<MockApiOptions>): ContextDocument[] {
  return options.contextDocuments ?? contextDocuments;
}

function find(
  options: Readonly<MockApiOptions>,
  id: string | undefined,
): ContextDocument | MockResponse {
  return (
    documents(options).find((document) => document.id === id) ??
    error(404, 'Not Found', 'No such document')
  );
}

function isDocument(value: ContextDocument | MockResponse): value is ContextDocument {
  return 'title' in value;
}

function saved(previous: ContextDocument | null, body: unknown, version: number): ContextDocument {
  const input = ContextDocumentInputSchema.parse(body);
  return contextDocument(119, {
    ...(previous === null ? {} : { id: previous.id, readsThisWeek: previous.readsThisWeek }),
    title: input.title,
    body: input.body,
    tags: input.tags,
    alwaysInclude: input.alwaysInclude,
    scope:
      input.scope.kind === 'all'
        ? { kind: 'all' }
        : {
            kind: 'projects',
            projects: input.scope.projectIds.map((id) => ({
              id,
              name: id === project.id ? project.name : 'Project',
            })),
            hiddenCount: 0,
          },
    version,
    bytes: utf8Bytes(input.body),
  });
}

function replace(options: Readonly<MockApiOptions>, response: MockResponse) {
  if (response.status !== 200 && response.status !== 201) return {};
  const changed = JSON.parse(response.body) as ContextDocument;
  const others = documents(options).filter((document) => document.id !== changed.id);
  return { contextDocuments: [changed, ...others] };
}

export default {
  samples: contextSamples,
  routes: [
    {
      method: 'GET',
      path: list,
      respond: (_request, options) =>
        options.contextState === 'error'
          ? error(500, 'Internal Server Error', 'Service temporarily unavailable')
          : json(200, {
              documents: documents(options).map(({ body: _body, ...summary }) => summary),
            }),
    },
    {
      method: 'POST',
      path: list,
      respond: (request) => json(201, saved(null, request.body, 1)),
      update: (response, _request, options) => replace(options, response),
    },
    {
      method: 'GET',
      path: one,
      respond: (_request, options, match) => {
        const document = find(options, match[1]);
        return isDocument(document) ? json(200, document) : document;
      },
    },
    {
      method: 'PUT',
      path: one,
      respond: (request, options, match) => {
        const document = find(options, match[1]);
        if (!isDocument(document)) return document;
        const update = ContextDocumentUpdateSchema.parse(request.body);
        if (update.expectedVersion !== document.version) {
          return json(409, {
            statusCode: 409,
            error: 'Conflict',
            message: `The document changed since you opened it (now version ${String(document.version)}). Reload it.`,
            code: 'context_version_conflict',
          });
        }
        return json(200, saved(document, update.document, document.version + 1));
      },
      update: (response, _request, options) => replace(options, response),
    },
    {
      method: 'DELETE',
      path: one,
      respond: () => ({ status: 204, contentType: '', body: '' }),
      update: (_response, request, options) => ({
        contextDocuments: documents(options).filter(
          (document) => document.id !== one.exec(request.pathname)?.[1],
        ),
      }),
    },
    {
      method: 'GET',
      path: versions,
      respond: (_request, options, match) => {
        const document = find(options, match[1]);
        return isDocument(document) ? json(200, { versions: contextVersions(document) }) : document;
      },
    },
    {
      method: 'GET',
      path: version,
      respond: (_request, options, match) => {
        const document = find(options, match[1]);
        if (!isDocument(document)) return document;
        const summary = contextVersions(document).find((item) => item.version === Number(match[2]));
        if (summary === undefined) return error(404, 'Not Found', 'No such version');
        return json(200, {
          ...summary,
          body: `${document.body}\n\n(Version ${String(summary.version)})`,
          tags: document.tags,
          alwaysInclude: document.alwaysInclude,
        });
      },
    },
    {
      method: 'POST',
      path: restore,
      respond: (request, options, match) => {
        const document = find(options, match[1]);
        if (!isDocument(document)) return document;
        const { version: restored } = ContextRestoreSchema.parse(request.body);
        return json(200, {
          ...document,
          version: document.version + 1,
          body: `${document.body}\n\n(Restored from version ${String(restored)})`,
        });
      },
      update: (response, _request, options) => replace(options, response),
    },
  ],
} satisfies FixtureContribution;
