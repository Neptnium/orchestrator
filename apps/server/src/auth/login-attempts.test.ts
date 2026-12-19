import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/database.js';
import {
  AUTH_ATTEMPT_PRUNE_INTERVAL_MS,
  pruneExpiredAuthAttempts,
  pruneExpiredAuthAttemptsWhenDue,
} from './login-attempts.js';

function fakeDb() {
  const deleteFrom = vi.fn(() => ({
    where: () => ({ executeTakeFirst: () => Promise.resolve({ numDeletedRows: 3n }) }),
  }));
  return { db: { deleteFrom } as unknown as Db, deleteFrom };
}

describe('login attempt pruning', () => {
  it('prunes at most once per interval and never on the first call', async () => {
    const { db, deleteFrom } = fakeDb();
    const start = 1_000_000;
    await pruneExpiredAuthAttemptsWhenDue(db, start);
    await pruneExpiredAuthAttemptsWhenDue(db, start + AUTH_ATTEMPT_PRUNE_INTERVAL_MS - 1);
    expect(deleteFrom).not.toHaveBeenCalled();

    await pruneExpiredAuthAttemptsWhenDue(db, start + AUTH_ATTEMPT_PRUNE_INTERVAL_MS);
    expect(deleteFrom).toHaveBeenCalledTimes(1);
    expect(deleteFrom).toHaveBeenCalledWith('login_attempts');
    await pruneExpiredAuthAttemptsWhenDue(db, start + 2 * AUTH_ATTEMPT_PRUNE_INTERVAL_MS - 1);
    expect(deleteFrom).toHaveBeenCalledTimes(1);
  });

  it('prunes once for concurrent due callers', async () => {
    const { db, deleteFrom } = fakeDb();
    await pruneExpiredAuthAttemptsWhenDue(db, 0);
    const due = AUTH_ATTEMPT_PRUNE_INTERVAL_MS;
    await Promise.all([
      pruneExpiredAuthAttemptsWhenDue(db, due),
      pruneExpiredAuthAttemptsWhenDue(db, due),
      pruneExpiredAuthAttemptsWhenDue(db, due),
    ]);
    expect(deleteFrom).toHaveBeenCalledTimes(1);
  });

  it('restarts the schedule after an explicit prune and keeps one per database', async () => {
    const first = fakeDb();
    const second = fakeDb();
    await pruneExpiredAuthAttemptsWhenDue(first.db, 0);
    expect(await pruneExpiredAuthAttempts(first.db, AUTH_ATTEMPT_PRUNE_INTERVAL_MS - 10)).toBe(3);
    await pruneExpiredAuthAttemptsWhenDue(first.db, AUTH_ATTEMPT_PRUNE_INTERVAL_MS);
    expect(first.deleteFrom).toHaveBeenCalledTimes(1);

    await pruneExpiredAuthAttemptsWhenDue(second.db, AUTH_ATTEMPT_PRUNE_INTERVAL_MS);
    expect(second.deleteFrom).not.toHaveBeenCalled();
  });
});
