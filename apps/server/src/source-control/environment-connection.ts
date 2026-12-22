import { type Selectable, sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import type { SourceControlConnectionsTable } from '../db/schema.js';

/**
 * Name under which `installation_settings_imports` records that the GitHub
 * App of the environment (`ORCH_GITHUB_*`) was imported as a stored
 * connection: from then on the stored row answers for
 * `ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID`, in use or removed, and the
 * variables are ignored.
 */
export const ENVIRONMENT_GITHUB_APP_AREA = 'sourceControl.githubApp';

/**
 * Tells whether the GitHub App of the environment was imported as a stored
 * connection ({@link ENVIRONMENT_GITHUB_APP_AREA}).
 *
 * @remarks
 * Read from Postgres at each call, so every server of an installation
 * switches at the same moment, and a removed imported connection is not
 * served again by variables left in the secrets file.
 *
 * @param db - Connection or transaction.
 * @returns True once the import ran.
 */
export async function environmentConnectionImported(db: DbOrTx): Promise<boolean> {
  const row = await db
    .selectFrom('installation_settings_imports')
    .select('area')
    .where('area', '=', ENVIRONMENT_GITHUB_APP_AREA)
    .executeTakeFirst();
  return row !== undefined;
}

/** A stored connection row. */
type ConnectionRow = Selectable<SourceControlConnectionsTable>;

/**
 * Reads the stored connections in use and whether the environment's GitHub
 * App was imported, in one statement.
 *
 * @remarks
 * One statement is one snapshot. Read separately, the rows could be read
 * before another server finishes the import and the marker after it: the
 * reader would then find no stored row and hide the environment's App, and
 * serve no connection at all for that call.
 *
 * @param db - Connection or transaction.
 * @param id - Only this connection; every connection in use when absent.
 * @returns The rows, oldest first, and true once the import ran.
 */
export async function storedConnectionsWithImport(
  db: DbOrTx,
  id?: string,
): Promise<{ imported: boolean; rows: ConnectionRow[] }> {
  const found = await db
    .selectFrom(sql<{ one: number }>`(select 1 as one)`.as('one'))
    .leftJoin('installation_settings_imports as marker', (join) =>
      join.on('marker.area', '=', ENVIRONMENT_GITHUB_APP_AREA),
    )
    .leftJoin('source_control_connections as connection', (join) => {
      const inUse = join.on('connection.removed_at', 'is', null);
      return id === undefined ? inUse : inUse.on('connection.id', '=', id);
    })
    .selectAll('connection')
    .select('marker.area as imported_area')
    .orderBy('connection.created_at')
    .orderBy('connection.id')
    .execute();
  const rows: ConnectionRow[] = [];
  for (const { imported_area: _area, ...row } of found) {
    if (isStored(row)) rows.push(row);
  }
  return { imported: found.some(({ imported_area }) => imported_area !== null), rows };
}

/**
 * Tells a joined connection row from the empty side of the left join.
 *
 * @param row - The connection columns of a joined row.
 * @returns True when the row is a connection.
 */
function isStored(row: {
  [Column in keyof ConnectionRow]: ConnectionRow[Column] | null;
}): row is ConnectionRow {
  return row.id !== null;
}
