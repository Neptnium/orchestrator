import { PRODUCT_VERSION } from '@app/protocol';
import { TransactionBuilder } from 'kysely';
import { Migrator } from 'kysely/migration';
import { expect, it, vi } from 'vitest';
import { createDatabase, migrateToLatest } from './database.js';

it('reports an unknown applied migration as a startup version mismatch', async () => {
  const db = createDatabase('postgres://localhost');
  const error = new Error(
    'corrupted migrations: previously executed migration 9999-future is missing',
  );
  const migrate = vi.spyOn(Migrator.prototype, 'migrateToLatest').mockResolvedValue({ error });
  const rename = vi.spyOn(TransactionBuilder.prototype, 'execute').mockResolvedValue(undefined);
  try {
    await expect(migrateToLatest(db)).rejects.toThrow(
      `Server ${PRODUCT_VERSION} cannot start: database migration 9999-future`,
    );
    migrate.mockResolvedValue({ error: new Error('permission denied') });
    await expect(migrateToLatest(db)).rejects.toThrow(
      'Migration (unknown) failed: permission denied',
    );
  } finally {
    rename.mockRestore();
    migrate.mockRestore();
    await db.destroy();
  }
});
