import { createHash } from 'node:crypto';
import type { WorkspaceChanges } from '@app/protocol';
import type { Db } from '../db/database.js';

/** The authorized user's review scope in one session repository. */
export interface ReviewOwner {
  sessionId: string;
  userId: string;
  repository: string;
}

// A readable path can exceed the B-tree limit for a primary-key entry.
function pathDigest(path: string): Buffer {
  return createHash('sha256').update(path).digest();
}

function marks(db: Db, owner: ReviewOwner) {
  return db
    .selectFrom('file_review_state')
    .where('session_id', '=', owner.sessionId)
    .where('user_id', '=', owner.userId)
    .where('repository', '=', owner.repository);
}

/**
 * Projects current marks onto a change list by comparing each file's identity.
 * @param db - Database connection.
 * @param owner - Authorized user and repository.
 * @param files - Current changes from the runner.
 * @returns The same files with per-user viewed flags.
 */
export async function withViewed(
  db: Db,
  owner: ReviewOwner,
  files: Omit<WorkspaceChanges['files'][number], 'viewed'>[],
): Promise<WorkspaceChanges['files']> {
  if (files.length === 0) return [];
  const rows = await marks(db, owner)
    .select(['path', 'identity'])
    .where(
      'path_digest',
      'in',
      files.map(({ path }) => pathDigest(path)),
    )
    .execute();
  const byPath = new Map(rows.map(({ path, identity }) => [path, identity]));
  return files.map((file) => ({ ...file, viewed: byPath.get(file.path) === file.identity }));
}

/**
 * Saves the identity the user reviewed. Retrying the same mark is idempotent.
 * @param db - Database connection.
 * @param owner - Authorized user and repository.
 * @param path - Repository-relative file path.
 * @param identity - Identity returned by the runner for the version the user viewed.
 */
export async function markViewed(
  db: Db,
  owner: ReviewOwner,
  path: string,
  identity: string,
): Promise<void> {
  await db
    .insertInto('file_review_state')
    .values({
      session_id: owner.sessionId,
      user_id: owner.userId,
      repository: owner.repository,
      path,
      path_digest: pathDigest(path),
      identity,
    })
    .onConflict((conflict) =>
      conflict
        .columns(['session_id', 'user_id', 'repository', 'path_digest'])
        .doUpdateSet({ identity }),
    )
    .execute();
}

/**
 * Removes the user's mark for a file.
 * @param db - Database connection.
 * @param owner - Authorized user and repository.
 * @param path - Repository-relative file path.
 */
export async function unmarkViewed(db: Db, owner: ReviewOwner, path: string): Promise<void> {
  await db
    .deleteFrom('file_review_state')
    .where('session_id', '=', owner.sessionId)
    .where('user_id', '=', owner.userId)
    .where('repository', '=', owner.repository)
    .where('path_digest', '=', pathDigest(path))
    .where('path', '=', path)
    .execute();
}
