import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Migration, MigrationProvider } from 'kysely/migration';

/** Discovers and loads numbered migration files from one directory. */
export class DirectoryMigrationProvider implements MigrationProvider {
  private migrations?: Promise<Record<string, Migration>>;

  /**
   * Creates a provider for one migration directory.
   *
   * @param directory - Directory to scan, defaulting to this build's migrations.
   */
  constructor(
    private readonly directory = fileURLToPath(new URL('./migrations/', import.meta.url)),
  ) {}

  /**
   * Loads the migration modules once so startup and readiness share the same set.
   *
   * @returns The modules keyed by filename without its extension, in name order.
   * @throws Error if a file cannot be loaded, has invalid exports, or reuses a prefix.
   */
  getMigrations(): Promise<Record<string, Migration>> {
    return (this.migrations ??= this.loadMigrations());
  }

  private async loadMigrations(): Promise<Record<string, Migration>> {
    const entries = await readdir(this.directory, { withFileTypes: true });
    const files = entries
      .filter((entry) => entry.isFile())
      .map(({ name }) => name)
      .filter(
        (name) =>
          /^\d{4}-.+\.[jt]s$/.test(name) && !name.includes('.test.') && !name.endsWith('.d.ts'),
      )
      .sort();

    const prefixes = new Map<string, string>();
    for (const file of files) {
      const prefix = file.slice(0, 4);
      const previous = prefixes.get(prefix);
      if (previous !== undefined) {
        throw new Error(`Duplicate migration prefix ${prefix}: ${previous} and ${file}`);
      }
      prefixes.set(prefix, file);
    }

    const migrations: Record<string, Migration> = {};
    for (const file of files) {
      const migration = (await import(pathToFileURL(join(this.directory, file)).href)) as Migration;
      if (
        typeof migration.up !== 'function' ||
        (migration.down !== undefined && typeof migration.down !== 'function')
      ) {
        throw new Error(
          `Invalid migration ${file}: expected an up function and an optional down function`,
        );
      }
      migrations[file.slice(0, -3)] = migration;
    }
    return migrations;
  }
}

/** The migration provider shared by the server's startup and readiness check. */
export const migrationProvider = new DirectoryMigrationProvider();
