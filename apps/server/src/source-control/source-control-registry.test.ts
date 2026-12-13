import { ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID } from '@app/protocol';
import { describe, expect, it, vi } from 'vitest';
import { grantableConnection } from '../organizations/repository-grant-store.js';
import { JsonLogger } from '../common/logger.js';
import type { Db } from '../db/database.js';
import { GitHostError, type GitHostProvider } from '../git-host/git-host-provider.js';
import { UnconfiguredGitHostProvider } from '../git-host/unconfigured-git-host-provider.js';
import type { SourceControlProviderKit } from './source-control-kit.js';
import type { SourceControlConnectionRecord } from './source-control-records.js';
import { SourceControlRegistry } from './source-control-registry.js';

const ALL = [
  'repository_fetch',
  'repository_push',
  'branches',
  'change_requests',
  'checks',
  'reviews',
  'webhooks',
];

function record(
  id: string,
  changes: Partial<SourceControlConnectionRecord> = {},
): SourceControlConnectionRecord {
  return {
    id,
    provider: 'github',
    vcs: 'git',
    source: 'settings',
    baseUrl: 'https://github.com',
    repositoryHost: 'github.com',
    apiUrl: 'https://api.github.com',
    displayName: id,
    status: 'connected',
    statusReason: null,
    statusMessage: null,
    details: { appId: id },
    capabilities: ALL,
    limitations: [],
    reach: [{ account: 'acme', repositories: 'all' }],
    createdBy: null,
    createdAt: new Date('2026-12-12T10:00:00Z'),
    updatedAt: new Date('2026-12-12T10:00:00Z'),
    checkedAt: null,
    ...changes,
  };
}

/** A git client whose `getRepository` answers with its connection id, or fails. */
function client(id: string, failure?: GitHostError): GitHostProvider {
  const base = new UnconfiguredGitHostProvider({ name: 'github', configured: true });
  return Object.assign(base, {
    getRepository: () =>
      failure === undefined
        ? Promise.resolve({ id, owner: 'acme', name: 'widgets' })
        : Promise.reject(failure),
  });
}

function registryWith(
  records: SourceControlConnectionRecord[],
  clients: Record<string, GitHostProvider>,
  environment: SourceControlConnectionRecord[] = [],
): { registry: SourceControlRegistry; builds: string[] } {
  const builds: string[] = [];
  const kit: SourceControlProviderKit = {
    provider: 'github',
    build: (connection) => {
      builds.push(connection.id);
      const found = clients[connection.id];
      return found === undefined ? Promise.reject(new Error('no secrets')) : Promise.resolve(found);
    },
    check: () => Promise.resolve(),
    environmentConnections: () => Promise.resolve(environment),
  };
  const all = [...records, ...environment];
  const grants = all.map((record) => ({
    organization_id: ORGANIZATION,
    connectionId: record.id,
    connectionIdentity: grantableConnection(record).identity,
    pattern: '*',
  }));
  const db = {
    selectFrom: () => ({
      select: () => ({ where: () => ({ execute: () => Promise.resolve(grants) }) }),
    }),
  };
  const registry = new SourceControlRegistry(db as unknown as Db, [kit], new JsonLogger('error'));
  vi.spyOn(registry, 'connection').mockImplementation((id) =>
    Promise.resolve(all.find((record) => record.id === id) ?? null),
  );
  vi.spyOn(registry, 'connections').mockResolvedValue([...records, ...environment]);
  return { registry, builds };
}

const ORGANIZATION = 'a0000000-0000-4000-8000-000000000100';
const URL_OF = 'https://github.com/acme/widgets';
const notInstalled = (): GitHostError =>
  new GitHostError('not_found', 'not installed', { status: 404, notInstalled: true });

describe('SourceControlRegistry', () => {
  it('serves only connections on the URL host, best coverage first, settings before environment', async () => {
    const environment = record(ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID, {
      source: 'environment',
      createdAt: new Date('2026-01-01T00:00:00Z'),
    });
    const elsewhere = record('a0000000-0000-4000-8000-000000000001', {
      baseUrl: 'https://ghe.example.com',
      repositoryHost: 'ghe.example.com',
    });
    const other = record('a0000000-0000-4000-8000-000000000002', {
      reach: [{ account: 'someone-else', repositories: 'all' }],
    });
    const selected = record('a0000000-0000-4000-8000-000000000003', {
      createdAt: new Date('2026-12-12T11:00:00Z'),
      reach: [{ account: 'ACME', repositories: ['Widgets'] }],
    });
    const { registry } = registryWith(
      [elsewhere, other, selected],
      {
        [elsewhere.id]: client(elsewhere.id),
        [other.id]: client(other.id),
        [selected.id]: client(selected.id),
        [environment.id]: client(environment.id),
      },
      [environment],
    );
    const ranked = await registry.forRepository(URL_OF, ORGANIZATION);
    expect(ranked.map((serving) => [serving.provider.connectionId, serving.coverage])).toEqual([
      [selected.id, 'repository'],
      [environment.id, 'repository'],
      [other.id, 'none'],
    ]);
    expect(ranked[0]?.repository).toEqual({ owner: 'acme', name: 'widgets' });
    expect(await registry.forRepository('https://gitlab.com/acme/widgets', ORGANIZATION)).toEqual(
      [],
    );
  });

  it('moves to the next connection only when the first is not installed on the repository', async () => {
    const first = record('a0000000-0000-4000-8000-000000000010');
    const second = record('a0000000-0000-4000-8000-000000000011', {
      createdAt: new Date('2026-12-12T12:00:00Z'),
    });
    const { registry } = registryWith([first, second], {
      [first.id]: client(first.id, notInstalled()),
      [second.id]: client(second.id),
    });
    const used = await registry.useRepository(URL_OF, ORGANIZATION, (serving) =>
      serving.provider.repositories.getRepository(serving.repository),
    );
    expect(used).toMatchObject({ id: second.id });
  });

  it('never moves on after another failure, and answers the first refusal when all refuse', async () => {
    const first = record('a0000000-0000-4000-8000-000000000020');
    const second = record('a0000000-0000-4000-8000-000000000021', {
      createdAt: new Date('2026-12-12T12:00:00Z'),
    });
    const outage = new GitHostError('server', 'GitHub failed', { status: 502 });
    const { registry } = registryWith([first, second], {
      [first.id]: client(first.id, outage),
      [second.id]: client(second.id),
    });
    await expect(
      registry.useRepository(URL_OF, ORGANIZATION, (serving) =>
        serving.provider.repositories.getRepository(serving.repository),
      ),
    ).rejects.toBe(outage);

    const refusal = notInstalled();
    const refused = registryWith([first, second], {
      [first.id]: client(first.id, refusal),
      [second.id]: client(second.id, notInstalled()),
    });
    await expect(
      refused.registry.useRepository(URL_OF, ORGANIZATION, (serving) =>
        serving.provider.repositories.getRepository(serving.repository),
      ),
    ).rejects.toBe(refusal);
  });

  it('answers not_configured when no connection is on the host', async () => {
    const { registry } = registryWith([], {});
    await expect(
      registry.useRepository(URL_OF, ORGANIZATION, () => Promise.resolve(1)),
    ).rejects.toMatchObject({
      kind: 'not_configured',
    });
  });

  it('builds a client once per connection version, and gives an unusable one a failing client', async () => {
    const usable = record('a0000000-0000-4000-8000-000000000030');
    const broken = record('a0000000-0000-4000-8000-000000000031');
    const { registry, builds } = registryWith([usable, broken], {
      [usable.id]: client(usable.id),
    });
    await registry.provider(usable);
    await registry.provider(usable);
    expect(builds).toEqual([usable.id]);
    await registry.provider({ ...usable, updatedAt: new Date('2026-12-12T13:00:00Z') });
    expect(builds).toEqual([usable.id, usable.id]);

    const provider = await registry.provider(broken);
    await expect(
      provider.repositories.getRepository({ owner: 'acme', name: 'widgets' }),
    ).rejects.toMatchObject({ kind: 'unauthorized' });
    // Not kept: the next use tries again.
    await registry.provider(broken);
    expect(builds.filter((id) => id === broken.id)).toHaveLength(2);
  });

  it('exposes only the operations a connection declares', async () => {
    const limited = record('a0000000-0000-4000-8000-000000000040', {
      capabilities: ['repository_fetch', 'branches'],
    });
    const { registry } = registryWith([limited], { [limited.id]: client(limited.id) });
    const provider = await registry.provider(limited);
    expect(provider.credentials).not.toBeNull();
    expect(provider.branches).not.toBeNull();
    expect(provider.changeRequests).toBeNull();
    expect(provider.checks).toBeNull();
    expect(provider.reviews).toBeNull();
    expect(provider.has('repository_push')).toBe(false);
  });
});
