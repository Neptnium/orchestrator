import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { DirectoryMigrationProvider, migrationProvider } from './migration-provider.js';

const legacyNames = [
  '0001-initial',
  '0002-sandbox-cleanup',
  '0003-login-attempts',
  '0004-composer',
  '0005-projects',
  '0006-blob-deletions',
  '0007-setup',
  '0008-usage',
  '0009-notifications',
  '0010-reviews',
  '0011-git',
  '0012-orchestrator',
  '0013-pull-requests',
  '0014-history-budget',
  '0015-model-catalog-per-user',
  '0016-f19-session-projection',
  '0017-settings',
  '0018-attachments-retention',
  '0019-automations-artifacts',
  '0020-sandbox-volume-caps',
  '0021-runner-token-scopes',
  '0022-agent-credential-keys',
  '0023-source-control-connections',
  '0024-source-control-github-manifests',
  '0025-gitlab',
  '0026-model-gateway',
  '0027-agent-accounts',
];

it('discovers the source migrations in order and preserves every legacy Kysely key', async () => {
  const keys = Object.keys(await migrationProvider.getMigrations());
  expect(keys.slice(0, legacyNames.length)).toEqual(legacyNames);

  const entries = await readdir(new URL('./migrations/', import.meta.url), { withFileTypes: true });
  const sourceNames = entries
    .filter(
      (entry) => entry.isFile() && /^(?!.*\.test\.)(?!.*\.d\.ts$)\d{4}-.+\.[jt]s$/.test(entry.name),
    )
    .map((entry) => entry.name.slice(0, -3))
    .sort();
  expect(keys).toEqual(sourceNames);
});

it('loads only numbered .js and .ts migration files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'db-migrations-'));
  try {
    const module = 'export async function up() {}';
    await writeFile(join(directory, '0002-second.js'), module);
    await writeFile(join(directory, '0001-first.ts'), module);
    await mkdir(join(directory, '0003-directory.ts'));
    for (const file of [
      '0001-first.test.ts',
      '0002-second.test.js',
      '0002-second.js.map',
      '0002-second.d.ts',
      '0003-unhandled.mjs',
      '03-short.ts',
      'helper.ts',
    ]) {
      await writeFile(join(directory, file), 'throw new Error("Unexpected migration import");');
    }

    const migrations = await new DirectoryMigrationProvider(directory).getMigrations();
    expect(Object.keys(migrations)).toEqual(['0001-first', '0002-second']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('reports both filenames when migrations share a prefix', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'db-migrations-'));
  try {
    await writeFile(join(directory, '0001-first.ts'), '');
    await writeFile(join(directory, '0001-second.js'), '');
    await expect(new DirectoryMigrationProvider(directory).getMigrations()).rejects.toThrow(
      'Duplicate migration prefix 0001: 0001-first.ts and 0001-second.js',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
