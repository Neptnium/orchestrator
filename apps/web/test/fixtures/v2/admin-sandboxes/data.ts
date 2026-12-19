import {
  AdminSandboxListSchema,
  AdminSandboxRowSchema,
  type AdminSandboxList,
  type AdminSandboxRow,
  type SandboxLocation,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import type { FixtureSample } from '../contracts.ts';
import { team } from '../organizations/data.ts';
import { fixtureId, fixtureTime, FIXTURE_NOW_MINUTES } from '../shared/ids.ts';

const GIB = 1024 ** 3;

/** A second organization, seen only by the instance admin. */
export const otherOrganization = { id: fixtureId(97, 100), name: 'Research Lab' };

/** The local Docker engine of the samples. */
export const localDocker: SandboxLocation = {
  id: 'docker:this host',
  provider: 'docker',
  host: 'this host',
  label: 'Docker · this host',
};

/**
 * One sample row: a running Claude Code session on the local engine, with a
 * fresh usage sample.
 *
 * @param n - Distinguishes ids.
 * @param fields - Overrides.
 * @returns The row, checked against the protocol schema.
 */
export function adminSandboxRow(n: number, fields: Partial<AdminSandboxRow> = {}): AdminSandboxRow {
  return AdminSandboxRowSchema.parse({
    sandboxId: fixtureId(97, n),
    status: 'running',
    organization: { id: team.id, name: team.name },
    project: { id: fixtureId(97, 50), name: 'payments-api' },
    session: {
      id: fixtureId(97, 200 + n),
      title: 'pay-482-idempotency',
      branch: 'pay-482-idempotency',
      driver: 'claude-code',
      approvalMode: 'approve_for_me',
      owner: { id: account.id, name: 'Priya Raman' },
    },
    sessionCount: 1,
    repository: 'acme/payments-api',
    location: localDocker,
    granted: { cpus: 2, memoryBytes: 8 * GIB },
    usage: {
      cpuCores: 0.4,
      memoryBytes: Math.round(3.1 * GIB),
      memoryLimitBytes: 8 * GIB,
      cpuLimitCores: 2,
      sampledAt: fixtureTime(FIXTURE_NOW_MINUTES, -5),
    },
    egress: { mode: 'restricted', allowlistSize: 3 },
    isolation: { unit: 'container', profile: 'standard' },
    dockerAccess: 'none',
    injectedSecrets: 2,
    unpushedChanges: null,
    startedAt: fixtureTime(FIXTURE_NOW_MINUTES - 41),
    ...fields,
  });
}

/** Sandboxes whose sessions reported changes after their last push (the long backfill). */
export const unpushedSandboxIds: readonly string[] = [fixtureId(97, 3)];

/** The sample sandboxes: every state the page draws. */
export const adminSandboxRows: AdminSandboxRow[] = [
  adminSandboxRow(1),
  adminSandboxRow(2, {
    session: {
      id: fixtureId(97, 202),
      title: 'deps/stripe-go-v82',
      branch: 'deps/stripe-go-v82',
      driver: 'codex',
      approvalMode: 'auto_approve',
      owner: { id: fixtureId(1, 25), name: 'alex@example.com' },
    },
    usage: {
      cpuCores: 1.3,
      memoryBytes: Math.round(5.2 * GIB),
      memoryLimitBytes: 8 * GIB,
      cpuLimitCores: 4,
      sampledAt: fixtureTime(FIXTURE_NOW_MINUTES, -3),
    },
    granted: { cpus: 4, memoryBytes: 8 * GIB },
    startedAt: fixtureTime(FIXTURE_NOW_MINUTES - 6),
  }),
  adminSandboxRow(3, {
    session: {
      id: fixtureId(97, 203),
      title:
        'Migrate the settlement backfill to the new ledger schema and keep the old reports readable during the cutover',
      branch: 'settlement-backfill',
      driver: 'claude-code',
      approvalMode: 'auto',
      owner: { id: account.id, name: 'Priya Raman' },
    },
    sessionCount: 2,
    repository: 'acme/data-pipeline-with-a-very-long-repository-name',
    granted: { cpus: 8, memoryBytes: 16 * GIB },
    usage: {
      cpuCores: 7.1,
      memoryBytes: 13 * GIB,
      memoryLimitBytes: 16 * GIB,
      cpuLimitCores: 8,
      sampledAt: fixtureTime(FIXTURE_NOW_MINUTES, -8),
    },
    egress: { mode: 'restricted', allowlistSize: 5 },
    isolation: { unit: 'container', profile: 'hardened' },
    startedAt: fixtureTime(FIXTURE_NOW_MINUTES - 57),
  }),
  adminSandboxRow(4, {
    organization: otherOrganization,
    project: { id: fixtureId(97, 51), name: 'mobile-app' },
    session: {
      id: fixtureId(97, 204),
      title: 'receipts-rounding',
      branch: null,
      driver: 'fake',
      approvalMode: 'approve_for_me',
      owner: { id: fixtureId(97, 300), name: 'sam@example.com' },
    },
    repository: 'acme/mobile-app',
    usage: null,
    egress: { mode: 'open', allowlistSize: null },
    injectedSecrets: 0,
    startedAt: fixtureTime(FIXTURE_NOW_MINUTES - 18),
  }),
  adminSandboxRow(5, {
    status: 'sleeping',
    session: {
      id: fixtureId(97, 205),
      title: 'flaky-payout-test',
      branch: 'flaky-payout-test',
      driver: 'claude-code',
      approvalMode: 'approve_for_me',
      owner: { id: account.id, name: 'Priya Raman' },
    },
    repository: 'acme/ledger-service',
    usage: null,
    startedAt: fixtureTime(FIXTURE_NOW_MINUTES - 190),
  }),
];

/**
 * Builds the list the server would answer for some rows.
 *
 * @param rows - Rows before the filters.
 * @param state - State filter.
 * @param location - Location filter.
 * @param allOrganizations - Whether several organizations are listed.
 * @param reachable - Whether the provider answered.
 * @returns The list.
 */
export function adminSandboxList(
  rows: readonly AdminSandboxRow[],
  state: 'running' | 'paused' | 'all' = 'running',
  location?: string,
  allOrganizations = true,
  reachable = true,
): AdminSandboxList {
  const paused = new Set(['idle_stopping', 'sleeping', 'waking', 'wake_failed']);
  const located = rows.filter((row) => location === undefined || row.location.id === location);
  const runningRows = located.filter((row) => !paused.has(row.status));
  const pausedRows = located.filter((row) => paused.has(row.status));
  const locations = new Map<string, SandboxLocation & { running: number }>();
  for (const row of rows) {
    const entry = locations.get(row.location.id) ?? { ...row.location, running: 0 };
    if (!paused.has(row.status)) entry.running += 1;
    locations.set(row.location.id, entry);
  }
  return AdminSandboxListSchema.parse({
    provider: {
      name: 'docker',
      description: 'Docker containers · one per session · this host',
      reachable,
    },
    locations: [...locations.values()],
    counts: { running: runningRows.length, paused: pausedRows.length, all: located.length },
    allOrganizations,
    rows: state === 'running' ? runningRows : state === 'paused' ? pausedRows : located,
  });
}

/** The admin sandboxes samples, validated by the fixture test. */
export const adminSandboxSamples: FixtureSample[] = [
  {
    name: 'admin sandboxes list',
    schema: AdminSandboxListSchema,
    value: adminSandboxList(adminSandboxRows, 'all'),
  },
];
