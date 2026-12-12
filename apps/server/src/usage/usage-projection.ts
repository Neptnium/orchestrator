import type { SessionEvent, UsageMeter } from '@app/protocol';
import { type ColumnType, sql } from 'kysely';
import type { Tx } from '../db/database.js';
import type { SessionRow, Timestamp } from '../db/schema.js';

/** Latest usage snapshot per owner, driver and account label. */
export interface UsageReportsTable {
  user_id: string;
  driver: string;
  account_label: string | null;
  plan_label: string | null;
  meters: ColumnType<UsageMeter[], string, string>;
  /** Source session, retained even after that session is deleted. */
  session_id: string;
  reported_at: Timestamp;
  seq: number;
}

/**
 * Projects newly accepted usage events from a runner in the log transaction.
 * @param tx - The transaction writing the accepted events.
 * @param session - The locked session, which establishes the owner and driver.
 * @param events - Newly inserted usage events for that session.
 */
export async function projectUsageReports(
  tx: Tx,
  session: SessionRow,
  events: Extract<SessionEvent, { type: 'usage.updated' }>[],
): Promise<void> {
  const readings = events.filter((event) => event.payload.driver === session.driver);
  if (readings.length === 0) return;
  try {
    // Serialize usage writers for the same owner. Batches can update several
    // account keys in different orders, even across sessions of one driver.
    await tx
      .selectFrom('users')
      .select('id')
      .where('id', '=', session.owner_id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    for (const { payload, seq, ts } of readings) {
      const report = {
        user_id: session.owner_id,
        driver: payload.driver,
        account_label: payload.accountLabel,
        plan_label: payload.planLabel,
        meters: JSON.stringify(payload.meters),
        session_id: session.id,
        reported_at: ts,
        seq,
      };
      await tx
        .insertInto('usage_reports')
        .values(report)
        .onConflict((conflict) =>
          conflict.columns(['user_id', 'driver', 'account_label']).doUpdateSet({
            plan_label: report.plan_label,
            meters: report.meters,
            session_id: report.session_id,
            reported_at: report.reported_at,
            seq: report.seq,
          }).where(sql<boolean>`
              (excluded.reported_at, excluded.seq, excluded.session_id) >
              (usage_reports.reported_at, usage_reports.seq, usage_reports.session_id)
            `),
        )
        .execute();
    }
  } catch {
    // Database errors can include the account key or parts of the snapshot.
    throw new Error('Failed to project usage reports');
  }
}
