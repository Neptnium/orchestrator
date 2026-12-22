import type { DbOrTx } from '../db/database.js';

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
