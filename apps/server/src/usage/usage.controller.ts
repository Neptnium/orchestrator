import { Controller, Get, Header, Inject, InternalServerErrorException } from '@nestjs/common';
import { type Me, type UsageReport, UsageReportSchema } from '@app/protocol';
import { sql } from 'kysely';
import { CurrentUser } from '../auth/auth.guard.js';
import { DATABASE, type Db } from '../db/database.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';

const UsageReportsSchema = UsageReportSchema.array();

/** Serves the signed-in user's latest usage readings. */
@Controller('api/usage')
export class UsageController {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Lists the user's last reading per driver and account.
   * @param user - Authenticated user.
   * @returns Usage reports including windows that have since expired.
   */
  @Get()
  @Header('Cache-Control', 'private, no-store')
  async list(@CurrentUser() user: Me): Promise<UsageReport[]> {
    const rows = await this.db
      .selectFrom('usage_reports')
      .select([
        'driver',
        'account_label as accountLabel',
        'plan_label as planLabel',
        'meters',
        'session_id as sessionId',
        // Keep sub-millisecond precision when present in the event.
        sql<string>`to_char(reported_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
          'reportedAt',
        ),
      ])
      .where('user_id', '=', user.id)
      .where('source_known', '=', true)
      .where((eb) => projectReferenceMembership(user.id, eb.ref('usage_reports.project_id')))
      .orderBy('driver')
      .orderBy('account_label')
      .execute();
    const parsed = UsageReportsSchema.safeParse(
      rows.map((row) => ({ ...row, reportedAt: row.reportedAt.replace(/000Z$/, 'Z') })),
    );
    if (!parsed.success) throw new InternalServerErrorException('Invalid stored usage report');
    return parsed.data;
  }
}
