import type { Tx } from '../db/database.js';

/**
 * Deletes a user's push subscriptions beyond the newest `max`, by
 * registration order (`created_at`, then id).
 *
 * @remarks
 * Each subscription gets one push per notification, so their number bounds
 * the fan-out (SEC-09). Registration prunes after adding one; a notification
 * prunes before expanding into push jobs, for users above the cap after an
 * upgrade or a lowered `ORCH_PUSH_SUBSCRIPTIONS_PER_USER`.
 *
 * @param tx - Transaction holding the user's row lock.
 * @param userId - Subscriber.
 * @param max - Subscriptions kept.
 * @param keepId - A subscription always kept (the one being registered), counted in `max`.
 */
export async function prunePushSubscriptions(
  tx: Tx,
  userId: string,
  max: number,
  keepId?: string,
): Promise<void> {
  let others = tx.selectFrom('push_subscriptions').select('id').where('user_id', '=', userId);
  if (keepId !== undefined) others = others.where('id', '!=', keepId);
  await tx
    .deleteFrom('push_subscriptions')
    .where(
      'id',
      'in',
      others
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .offset(keepId === undefined ? max : max - 1),
    )
    .execute();
}
