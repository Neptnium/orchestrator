import {
  MEMORY_ROUTE,
  MemoryEntryInputSchema,
  MemoryEntryPatchSchema,
  MemoryListQuerySchema,
  type MemoryEntry,
  type MemoryList,
  type ProjectMemorySettings,
} from '@app/protocol';
import type { FixtureContribution, MockApiOptions, MockResponse } from '../contracts.ts';
import { error, json } from '../responses.ts';
import { memoryEntries, memoryEntry, memoryPolicy, memorySamples, memorySettings } from './data.ts';

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** The entries the server holds; the samples by default. */
    memoryEntries?: MemoryEntry[];
    /** The sample project's settings; review mode by default. */
    memorySettings?: ProjectMemorySettings;
    /** `error`: the list fails. */
    memoryState?: 'error';
  }
}

/**
 * Answers the list from a scenario's entries, filtered as the server does.
 *
 * @param search - The query string.
 * @param options - Mock state.
 * @returns The list, or a 400 for a query the server refuses.
 */
function list(search: URLSearchParams, options: Readonly<MockApiOptions>): MockResponse {
  if (options.memoryState === 'error') {
    return error(500, 'Internal Server Error', 'Service temporarily unavailable');
  }
  const parsed = MemoryListQuerySchema.safeParse(Object.fromEntries(search));
  if (!parsed.success) return error(400, 'Bad Request', parsed.error.message);
  const query = parsed.data;
  const all = options.memoryEntries ?? memoryEntries;
  const scoped = all.filter(
    (entry) => query.projectId === undefined || entry.projectId === query.projectId,
  );
  const words = (query.q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const entries = scoped.filter(
    (entry) =>
      (query.kind === undefined || entry.kind === query.kind) &&
      (query.status === undefined || entry.status === query.status) &&
      (query.author === undefined || entry.author.kind === query.author) &&
      words.every((word) => entry.text.toLowerCase().includes(word)),
  );
  const body: MemoryList = {
    entries,
    pendingCount: scoped.filter((entry) => entry.status === 'proposed').length,
    truncated: false,
  };
  return json(200, body);
}

const entryPath = /^\/api\/projects\/([^/]+)\/memory\/([^/]+)$/;

export default {
  samples: memorySamples,
  routes: [
    {
      method: 'GET',
      path: MEMORY_ROUTE,
      respond: (request, options) => list(request.searchParams, options),
    },
    {
      method: 'GET',
      path: /^\/api\/projects\/[^/]+\/memory\/settings$/,
      respond: (_request, options) => json(200, options.memorySettings ?? memorySettings),
    },
    {
      method: 'PUT',
      path: /^\/api\/projects\/[^/]+\/memory\/settings$/,
      respond: (request) => {
        const mode = (request.body as { mode: ProjectMemorySettings['mode'] }).mode;
        return json(200, { mode, ceiling: 'auto', effectiveMode: mode });
      },
      update: (response) =>
        response.status === 200
          ? { memorySettings: JSON.parse(response.body) as ProjectMemorySettings }
          : {},
    },
    {
      method: 'GET',
      path: /^\/api\/organizations\/[^/]+\/memory\/policy$/,
      respond: () => json(200, memoryPolicy),
    },
    {
      method: 'POST',
      path: /^\/api\/projects\/([^/]+)\/memory$/,
      respond: (request) => {
        const input = MemoryEntryInputSchema.parse(request.body);
        return json(201, memoryEntry(119, { ...input, pinned: input.pinned === true }));
      },
      update: (response, _request, options) => ({
        memoryEntries: [
          JSON.parse(response.body) as MemoryEntry,
          ...(options.memoryEntries ?? memoryEntries),
        ],
      }),
    },
    {
      method: 'PATCH',
      path: entryPath,
      respond: (request, options, match) => {
        const entry = (options.memoryEntries ?? memoryEntries).find((item) => item.id === match[2]);
        if (entry === undefined) return error(404, 'Not Found', 'No such memory entry');
        const patch = MemoryEntryPatchSchema.parse(request.body);
        const status = patch.status ?? entry.status;
        return json(200, {
          ...entry,
          ...patch,
          status,
          pinned: status === 'archived' ? false : (patch.pinned ?? entry.pinned),
        });
      },
      update: (response, _request, options) => {
        if (response.status !== 200) return {};
        const changed = JSON.parse(response.body) as MemoryEntry;
        return {
          memoryEntries: (options.memoryEntries ?? memoryEntries).map((entry) =>
            entry.id === changed.id ? changed : entry,
          ),
        };
      },
    },
    {
      method: 'DELETE',
      path: entryPath,
      respond: () => ({ status: 204, contentType: '', body: '' }),
      update: (_response, request, options) => {
        const id = entryPath.exec(request.pathname)?.[2];
        return {
          memoryEntries: (options.memoryEntries ?? memoryEntries).filter(
            (entry) => entry.id !== id,
          ),
        };
      },
    },
  ],
} satisfies FixtureContribution;
