import type { SessionEvent, UsageMeter } from '@app/protocol';
import { type ColumnType, type Generated, sql } from 'kysely';
import type { Tx } from '../db/database.js';
import type { SessionRow, Timestamp } from '../db/schema.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';

/** Latest usage snapshot per owner, driver and account label. */
export interface UsageReportsTable {
  user_id: string;
  driver: string;
  account_label: string | null;
  account_id: Generated<string | null>;
  plan_label: string | null;
  meters: ColumnType<UsageMeter[], string, string>;
  /** Source session, retained even after that session is deleted. */
  session_id: string;
  organization_id: Generated<string | null>;
  /** Source project, retained even after that session is deleted. */
  project_id: string | null;
  /** False for pre-visibility readings whose session was deleted before migration. */
  source_known: Generated<boolean>;
  reported_at: Timestamp;
  seq: number;
}

/**
 * Projects newly accepted usage events from a runner in the log transaction.
 *
 * @remarks
 * Keeps at most `maxAccounts` rows per owner and driver, the newest readings
 * in the order that replaces a snapshot (event time, seq, session): a sandbox
 * can name any number of accounts (SEC-09).
 *
 * @param tx - The transaction writing the accepted events.
 * @param session - The locked session, which establishes the owner and driver.
 * @param events - Newly inserted usage events for that session.
 * @param maxAccounts - Rows kept per owner and driver (`ORCH_USAGE_ACCOUNTS_PER_DRIVER`).
 */
export async function projectUsageReports(
  tx: Tx,
  session: SessionRow,
  events: Extract<SessionEvent, { type: 'usage.updated' }>[],
  maxAccounts: number,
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
    const source = await tx
      .selectFrom('sessions')
      .select('id')
      .where('id', '=', session.id)
      .where((eb) => projectReferenceMembership(session.owner_id, eb.ref('sessions.project_id')))
      .executeTakeFirst();
    if (source === undefined) return;
    for (const { payload, seq, ts } of readings) {
      const report = {
        user_id: session.owner_id,
        driver: payload.driver,
        account_label: payload.accountLabel,
        account_id:
          session.agent_account_selected_by === session.owner_id ? session.agent_account_id : null,
        plan_label: payload.planLabel,
        meters: JSON.stringify(payload.meters),
        session_id: session.id,
        project_id: session.project_id,
        reported_at: ts,
        seq,
      };
      await tx
        .insertInto('usage_reports')
        .values(report)
        .onConflict((conflict) =>
          conflict.columns(['user_id', 'driver', 'account_id', 'account_label']).doUpdateSet({
            plan_label: report.plan_label,
            meters: report.meters,
            session_id: report.session_id,
            project_id: report.project_id,
            source_known: true,
            reported_at: report.reported_at,
            seq: report.seq,
          }).where(sql<boolean>`
              (excluded.reported_at, excluded.seq, excluded.session_id) >
              (usage_reports.reported_at, usage_reports.seq, usage_reports.session_id)
            `),
        )
        .execute();
    }
    // The account label identifies a row of an owner and driver (unique, nulls
    // not distinct).
    await sql`
      delete from usage_reports old
      where old.user_id = ${session.owner_id} and old.driver = ${session.driver}
        and not exists (
          select 1 from (
            select account_id, account_label from usage_reports
            where user_id = ${session.owner_id} and driver = ${session.driver}
            order by reported_at desc, seq desc, session_id desc
            limit ${maxAccounts}
          ) kept
          where kept.account_label is not distinct from old.account_label
            and kept.account_id is not distinct from old.account_id
        )
    `.execute(tx);
  } catch {
    // Database errors can include the account key or parts of the snapshot.
    throw new Error('Failed to project usage reports');
  }
}
