import { apiError } from '../common/api-error.js';
import {
  effectiveMemoryMode,
  MAX_MEMORY_TEXT_LENGTH,
  MAX_PROJECT_MEMORY_ENTRIES,
  type ProjectMemoryMode,
  type RunnerMemoryEntry,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { secrets } from '../common/secrets.js';
import type { DbOrTx, Tx } from '../db/database.js';
import type { ProjectMemoryEntriesTable } from './memory-tables.js';

/** A project's memory setting, its organization's ceiling and the mode that applies. */
export interface MemoryModes {
  /** The project's setting (`off` without a row). */
  readonly mode: ProjectMemoryMode;
  /** The organization's ceiling (`auto` without a row). */
  readonly ceiling: ProjectMemoryMode;
  /** The more restrictive of both. */
  readonly effectiveMode: ProjectMemoryMode;
}

/**
 * Reads a project's memory modes.
 *
 * @param db - Connection or transaction.
 * @param projectId - Project.
 * @returns The modes, or undefined when the project does not exist.
 */
export async function memoryModes(db: DbOrTx, projectId: string): Promise<MemoryModes | undefined> {
  const row = await db
    .selectFrom('projects')
    .leftJoin('project_memory_settings as setting', 'setting.project_id', 'projects.id')
    .leftJoin(
      'organization_memory_policies as policy',
      'policy.organization_id',
      'projects.organization_id',
    )
    .select(['setting.mode', 'policy.ceiling'])
    .where('projects.id', '=', projectId)
    .executeTakeFirst();
  if (row === undefined) return undefined;
  const mode = row.mode ?? 'off';
  const ceiling = row.ceiling ?? 'auto';
  return { mode, ceiling, effectiveMode: effectiveMemoryMode(mode, ceiling) };
}

/**
 * Key of a project's memory advisory lock, from the canonical (lower-case)
 * spelling of its id: Postgres reads `A1…` and `a1…` as the same project,
 * so both must take the same lock.
 *
 * @param projectId - Project.
 * @returns The lock's text key.
 */
export function projectMemoryLockKey(projectId: string): string {
  return `project_memory:${projectId.toLowerCase()}`;
}

/**
 * Redacts entry text and checks the redacted text still fits: a
 * replacement can be longer than the secret it hides.
 *
 * @param text - Validated entry text.
 * @returns The redacted text.
 * @throws HttpException 400 `memory_text_too_long` past {@link MAX_MEMORY_TEXT_LENGTH}.
 */
export function redactEntryText(text: string): string {
  const redacted = secrets.redact(text);
  if (Array.from(redacted).length > MAX_MEMORY_TEXT_LENGTH) {
    throw apiError(
      400,
      `With secrets redacted, the entry is longer than ${String(MAX_MEMORY_TEXT_LENGTH)} characters. Shorten it.`,
      { code: 'memory_text_too_long' },
    );
  }
  return redacted;
}

/**
 * Serializes the writes that count a project's entries (cap) in this
 * transaction, without locking the project row itself.
 *
 * @param tx - Transaction.
 * @param projectId - Project.
 */
export async function lockProjectMemory(tx: Tx, projectId: string): Promise<void> {
  await sql`select pg_advisory_xact_lock(hashtextextended(${projectMemoryLockKey(projectId)}, 0))`.execute(
    tx,
  );
}

/**
 * Makes room for one more entry: past {@link MAX_PROJECT_MEMORY_ENTRIES},
 * deletes the oldest archived, unpinned entries; refuses when none is left
 * to delete. Call after {@link lockProjectMemory}.
 *
 * @param tx - Transaction.
 * @param projectId - Project.
 * @returns The number of archived entries deleted.
 * @throws HttpException 409 `memory_full` when the project is full.
 */
export async function makeRoom(tx: Tx, projectId: string): Promise<number> {
  const { count } = await tx
    .selectFrom('project_memory_entries')
    .select((eb) => eb.fn.countAll<string>().as('count'))
    .where('project_id', '=', projectId)
    .executeTakeFirstOrThrow();
  const excess = Number(count) - MAX_PROJECT_MEMORY_ENTRIES + 1;
  if (excess <= 0) return 0;
  const deleted = await tx
    .deleteFrom('project_memory_entries')
    .where(
      'id',
      'in',
      tx
        .selectFrom('project_memory_entries')
        .select('id')
        .where('project_id', '=', projectId)
        .where('status', '=', 'archived')
        .where('pinned', '=', false)
        .orderBy('updated_at')
        .orderBy('id')
        .limit(excess),
    )
    // Rechecked on the latest row version: an entry restored or pinned
    // while this delete waited for it stays.
    .where('status', '=', 'archived')
    .where('pinned', '=', false)
    .executeTakeFirst();
  const removed = Number(deleted.numDeletedRows);
  if (removed < excess) {
    throw apiError(
      409,
      `Project memory is full (${String(MAX_PROJECT_MEMORY_ENTRIES)} entries). Archive or delete entries first.`,
      { code: 'memory_full' },
    );
  }
  return removed;
}

/**
 * Escapes a word for a `LIKE` pattern (backslash is Postgres' default escape).
 *
 * @param word - Search word.
 * @returns The pattern `%word%`.
 */
export function likePattern(word: string): string {
  return `%${word.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/**
 * Splits a search into words, at most 10.
 *
 * @param query - Search text.
 * @returns Its distinct non-empty words.
 */
export function searchWords(query: string): string[] {
  return [...new Set(query.split(/\s+/).filter((word) => word !== ''))].slice(0, 10);
}

/**
 * Active entries of a project in injection priority: pinned first, then
 * the most recently used, then the newest. With words, only entries that
 * contain every word.
 *
 * @param db - Connection or transaction.
 * @param projectId - Project.
 * @param limit - Entries at most.
 * @param words - Words every entry must contain, case-insensitive.
 * @returns The entries.
 */
export function activeEntries(
  db: DbOrTx,
  projectId: string,
  limit: number,
  words: readonly string[] = [],
): Promise<Selectable<ProjectMemoryEntriesTable>[]> {
  let query = db
    .selectFrom('project_memory_entries')
    .selectAll()
    .where('project_id', '=', projectId)
    .where('status', '=', 'active');
  for (const word of words) query = query.where('text', 'ilike', likePattern(word));
  return query
    .orderBy('pinned', 'desc')
    .orderBy(sql`last_used_at desc nulls last`)
    .orderBy('created_at', 'desc')
    .orderBy('id')
    .limit(limit)
    .execute();
}

/**
 * Records that sessions received or found entries.
 *
 * @param db - Connection or transaction.
 * @param ids - Entries.
 */
export async function markUsed(db: DbOrTx, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await db
    .updateTable('project_memory_entries')
    .set({ last_used_at: sql<Date>`now()` })
    .where('id', 'in', ids)
    .execute();
}

/**
 * An entry as an agent sees it.
 *
 * @param row - Stored entry.
 * @returns The runner view.
 */
export function runnerEntry(row: Selectable<ProjectMemoryEntriesTable>): RunnerMemoryEntry {
  return { id: row.id, kind: row.kind, status: row.status, pinned: row.pinned, text: row.text };
}
