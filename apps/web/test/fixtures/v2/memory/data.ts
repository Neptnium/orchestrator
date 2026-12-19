import {
  MemoryEntrySchema,
  MemoryListSchema,
  OrganizationMemoryPolicySchema,
  ProjectMemorySettingsSchema,
  type MemoryEntry,
  type OrganizationMemoryPolicy,
  type ProjectMemorySettings,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import type { FixtureSample } from '../contracts.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';

/*
 * Project memory samples (docs/memory.md): one entry of each status and
 * author kind in the sample project, a pinned one and a long one, built
 * through the protocol schema.
 */

/** The second project the cross-project list names. */
export const MEMORY_OTHER_PROJECT = { id: fixtureId(81, 1), name: 'docs-site' };

/** The session whose agent wrote the agent samples. */
export const MEMORY_SESSION_ID = fixtureId(81, 2);

/**
 * Builds a sample entry.
 *
 * @param n - Its id, and how many minutes after the fixtures' epoch it was updated.
 * @param fields - Its other fields.
 * @returns The entry, valid for {@link MemoryEntrySchema}.
 */
export function memoryEntry(n: number, fields: Partial<MemoryEntry>): MemoryEntry {
  return MemoryEntrySchema.parse({
    id: fixtureId(82, n),
    projectId: project.id,
    projectName: project.name,
    text: 'Note',
    kind: 'other',
    status: 'active',
    pinned: false,
    author: { kind: 'person', userId: account.id, name: 'Alex Morgan' },
    createdAt: fixtureTime(n - 600),
    updatedAt: fixtureTime(n),
    lastUsedAt: null,
    ...fields,
  });
}

const agent = {
  kind: 'agent' as const,
  sessionId: MEMORY_SESSION_ID,
  sessionName: 'Fix flaky Redis tests',
};

/** The samples, pinned first then the most recently updated, as the server orders them. */
export const memoryEntries: MemoryEntry[] = [
  memoryEntry(90, {
    kind: 'command',
    pinned: true,
    text: 'Run `pnpm test:integration` with Docker running; `pnpm test` runs the unit tests only.',
    lastUsedAt: fixtureTime(115),
  }),
  memoryEntry(110, {
    kind: 'pitfall',
    status: 'proposed',
    author: agent,
    text: 'The Redis integration tests time out when the Docker VM has less than 4 GB of memory. Re-run once before debugging.',
  }),
  memoryEntry(100, {
    kind: 'convention',
    author: agent,
    text: 'Reviewers ask for Conventional Commits and one pull request per task.',
    lastUsedAt: fixtureTime(118),
  }),
  memoryEntry(80, {
    projectId: MEMORY_OTHER_PROJECT.id,
    projectName: MEMORY_OTHER_PROJECT.name,
    kind: 'decision',
    text:
      'Postgres stays the only source of truth for sessions. We tried caching the board in server memory in March and it drifted after restarts: two servers disagreed on which sessions were running, and a stale cache hid a finished review for an hour.\n\n' +
      'Keep the event bus for signals only. When a page needs fresh data, read it again from Postgres; when it needs it faster, add an index or a projection table, never an in-process map.',
    lastUsedAt: fixtureTime(60),
  }),
  memoryEntry(20, {
    kind: 'other',
    status: 'archived',
    text: 'The staging deploy needs the VPN.',
  }),
];

/** The sample project's settings: review mode, no organization restriction. */
export const memorySettings: ProjectMemorySettings = ProjectMemorySettingsSchema.parse({
  mode: 'review',
  ceiling: 'auto',
  effectiveMode: 'review',
});

/** The sample organization's policy. */
export const memoryPolicy: OrganizationMemoryPolicy = OrganizationMemoryPolicySchema.parse({
  ceiling: 'auto',
});

/** Samples checked by the fixture test. */
export const memorySamples: FixtureSample[] = [
  {
    name: 'memory list',
    schema: MemoryListSchema,
    value: { entries: memoryEntries, pendingCount: 1, truncated: false },
  },
  { name: 'memory settings', schema: ProjectMemorySettingsSchema, value: memorySettings },
  { name: 'memory policy', schema: OrganizationMemoryPolicySchema, value: memoryPolicy },
];
