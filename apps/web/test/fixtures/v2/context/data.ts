import {
  ContextDocumentListSchema,
  ContextDocumentSchema,
  ContextVersionListSchema,
  utf8Bytes,
  type ContextDocument,
  type ContextVersionSummary,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import type { FixtureSample } from '../contracts.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';

/*
 * Organization context samples (docs/context.md): a document for every
 * project, one always included and scoped to the sample project, and one
 * scoped to a project the caller cannot see.
 */

const editor = { userId: account.id, name: 'Alex Morgan' };

/**
 * Builds a sample document.
 *
 * @param n - Its id, and how many minutes after the fixtures' epoch it was updated.
 * @param fields - Its other fields.
 * @returns The document, valid for {@link ContextDocumentSchema}.
 */
export function contextDocument(n: number, fields: Partial<ContextDocument>): ContextDocument {
  const body = fields.body ?? '# Notes\n\nText.';
  return ContextDocumentSchema.parse({
    id: fixtureId(83, n),
    title: 'Notes',
    tags: [],
    scope: { kind: 'all' },
    alwaysInclude: false,
    version: 1,
    bytes: utf8Bytes(body),
    updatedAt: fixtureTime(n),
    updatedBy: editor,
    readsThisWeek: 0,
    body,
    ...fields,
  });
}

const architecture = `# Architecture overview

The server is a NestJS app over **Postgres**, the only source of truth. Runners dial out to the server over a WebSocket; the server never execs into containers.

## Modules

- \`apps/server\`: REST API, event log, jobs.
- \`apps/runner\`: the sandbox side: sessions, tools, the live browser.
- \`apps/web\`: this app.

## Rules

1. Keep state in Postgres, never in server memory.
2. The event bus carries signals, never data.
`;

/** The samples, most recently updated first. */
export const contextDocuments: ContextDocument[] = [
  contextDocument(110, {
    title: 'Release runbook',
    tags: ['runbook', 'release'],
    scope: { kind: 'projects', projects: [{ id: project.id, name: project.name }], hiddenCount: 0 },
    alwaysInclude: true,
    version: 4,
    readsThisWeek: 12,
    body: '# Release runbook\n\n1. Run `pnpm gate`.\n2. Tag the release.\n3. Watch the deploy for ten minutes.',
  }),
  contextDocument(90, {
    title: 'Architecture overview',
    tags: ['architecture'],
    version: 7,
    readsThisWeek: 31,
    body: architecture,
  }),
  contextDocument(40, {
    title: 'API style guide',
    tags: ['api', 'conventions'],
    scope: { kind: 'projects', projects: [], hiddenCount: 1 },
    readsThisWeek: 0,
    body: '# API style guide\n\nRoutes are nouns; mutations are audited.',
  }),
];

/** The history of a sample document, newest first. */
export function contextVersions(document: ContextDocument): ContextVersionSummary[] {
  return Array.from({ length: document.version }, (_, index) => {
    const version = document.version - index;
    return {
      version,
      change: version === 1 ? 'created' : version === 3 ? 'restored' : 'edited',
      restoredFrom: version === 3 ? 1 : null,
      title: document.title,
      bytes: document.bytes,
      changedAt: new Date(Date.parse(document.updatedAt) - index * 90 * 60_000).toISOString(),
      changedBy: editor,
    } as const;
  });
}

/** Samples checked by the fixture test. */
export const contextSamples: FixtureSample[] = [
  {
    name: 'context documents',
    schema: ContextDocumentListSchema,
    value: { documents: contextDocuments.map(({ body: _body, ...summary }) => summary) },
  },
  {
    name: 'context versions',
    schema: ContextVersionListSchema,
    value: { versions: contextVersions(contextDocuments[0]!) },
  },
];
