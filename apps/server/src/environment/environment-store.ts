import { EnvironmentVariableListSchema, type EnvironmentVariable } from '@app/protocol';
import { sql } from 'kysely';
import type { DbOrTx } from '../db/database.js';
import type { SealedSecret } from './secrets-provider.js';

/** Persisted columns used to build a name and status response. */
export interface VariableSummaryRow {
  /** Environment variable name. */
  name: string;
  /** Length of the sealed value, in UTF-16 code units. */
  value_length: number;
  /** Last time the variable was written. */
  updated_at: Date;
  /** Stored reference, or null when the variable uses the sealed store. */
  reference: unknown;
}

/**
 * Converts stored rows to strict name/status summaries.
 *
 * @param rows - Stored rows without ciphertext.
 * @returns Browser-safe variables, in the order provided by the caller.
 */
export function variableSummaries(rows: readonly VariableSummaryRow[]): EnvironmentVariable[] {
  return EnvironmentVariableListSchema.parse(
    rows.map((row) => ({
      name: row.name,
      set: row.value_length > 0 || row.reference !== null,
      updatedAt: row.updated_at.toISOString(),
    })),
  );
}

/**
 * Prefixes the organization UUID in the cipher's authenticated row data.
 *
 * @param organizationId - Organization UUID.
 * @returns A scope distinct from any project's UUID.
 */
export function organizationSecretScope(organizationId: string): string {
  return `organization:${organizationId}`;
}

/** Columns of an effective variable after project overrides are applied. */
export interface EffectiveVariable extends SealedSecret {
  /** True when inherited from the organization. */
  inherited: boolean;
  /** A validated reference is needed only for delivery. */
  reference: unknown;
  /** Stored length; zero when unset or external. */
  value_length: number;
}

/**
 * Reads the effective set variables of a project from one database snapshot.
 *
 * @param db - Database or transaction.
 * @param projectId - Project UUID.
 * @returns Effective rows in name order. An unset project variable masks inheritance.
 */
export async function effectiveEnvironment(
  db: DbOrTx,
  projectId: string,
): Promise<EffectiveVariable[]> {
  const columns = ['name', 'value_encrypted', 'key_id', 'value_length', 'reference'] as const;
  const effective = db
    .selectFrom('project_environment')
    .select([
      ...columns,
      sql<string>`project_id::text`.as('scope'),
      sql<boolean>`false`.as('inherited'),
    ])
    .where('project_id', '=', projectId)
    .unionAll(
      db
        .selectFrom('organization_secrets')
        .select([
          ...columns,
          sql<string>`organization_id::text`.as('scope'),
          sql<boolean>`true`.as('inherited'),
        ])
        .where('organization_id', '=', (eb) =>
          eb.selectFrom('projects').select('organization_id').where('id', '=', projectId),
        )
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('project_environment')
                .select('name')
                .where('project_id', '=', projectId)
                .whereRef('project_environment.name', '=', 'organization_secrets.name'),
            ),
          ),
        ),
    );
  const rows = await db
    .selectFrom(effective.as('effective'))
    .selectAll()
    .orderBy(sql`name collate "C"`)
    .execute();
  return rows
    .filter((row) => row.value_length > 0 || row.reference !== null)
    .map((row) => ({
      ...row,
      scope: row.inherited ? organizationSecretScope(row.scope) : row.scope,
    }));
}
