// Shared by the tests of the one-time imports from the server's environment.
import { sql } from 'kysely';
import { JsonLogger } from '../src/common/logger.js';
import type { Db } from '../src/db/database.js';

/** A logger that keeps its lines, for what an operator reads at start-up. */
export class RecordingLogger extends JsonLogger {
  readonly lines: { level: string; message: string; fields: string }[] = [];
  override child(): this {
    return this;
  }
  private keep(level: string, message: unknown, fields: unknown): void {
    this.lines.push({ level, message: String(message), fields: JSON.stringify(fields ?? {}) });
  }
  override info(message: unknown, fields?: unknown): void {
    this.keep('info', message, fields);
  }
  override warn(message: unknown, fields?: unknown): void {
    this.keep('warn', message, fields);
  }
}

/**
 * Tells whether any row of the database holds the value, in any column.
 *
 * @param db - The database.
 * @param value - A text that must not be stored in clear.
 * @returns True when a row contains it.
 */
export async function databaseHolds(db: Db, value: string): Promise<boolean> {
  const { rows } = await sql<{ table_name: string }>`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'`.execute(db);
  for (const { table_name } of rows) {
    const found = await sql<{ found: boolean }>`
      select exists (
        select 1 from ${sql.table(table_name)} as t where position(${value} in t::text) > 0
      ) as found`.execute(db);
    if (found.rows[0]?.found === true) return true;
  }
  return false;
}
