import { randomBytes, randomUUID } from 'node:crypto';
import {
  BUDGETS_SETTINGS_PAGE_PATH,
  budgetUsagePath,
  type Me,
  NotificationListSchema,
  type UpdateBudget,
} from '@app/protocol';
import { sql } from 'kysely';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BudgetRollups } from '../src/budgets/budget-rollups.service.js';
import { usageAlertDeliverable } from '../src/budgets/usage-alert-delivery.js';
import { usageTrends } from '../src/budgets/usage-forecast.js';
import { monthForecast } from '../src/budgets/usage-insights.js';
import { PushService } from '../src/notifications/push.service.js';
import { PushTransport } from '../src/notifications/push-transport.js';
import {
  startSettingsServer,
  stopSettingsServer,
  type SettingsTestServer,
} from './settings-harness.js';

const blank: UpdateBudget = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: 80,
  concurrentSessions: null,
  concurrentSandboxes: null,
};

let test: SettingsTestServer;
let organization: string;
let owner: Me;
let member: Me;

beforeEach(async () => {
  test = await startSettingsServer({
    ORCH_ENVIRONMENT_KEY: randomBytes(32).toString('base64'),
    ORCH_PUSH_ENCRYPTION_KEY: randomBytes(32).toString('base64url'),
  });
  owner = await test.api.json('GET', '/api/auth/me');
  member = await test.other.json('GET', '/api/auth/me');
  const current = owner.currentOrganization;
  if (current == null) throw new Error('Missing fixture organization');
  organization = current.id;
});

afterEach(async () => {
  await stopSettingsServer(test);
});

/** Records a member's usage on UTC days in the ledger that limits read. */
async function ledger(days: readonly [string, number][], userId = owner.id): Promise<void> {
  for (const [day, tokens] of days) {
    await sql`
      insert into budget_usage_daily
        (day, organization_id, project_id, user_id, input_tokens, output_tokens, turns, requests)
      values (${day}::date, ${organization}, null, ${userId}, ${tokens}, 0, 1, 0)
      on conflict (organization_id, day, project_id, user_id) do update
        set input_tokens = budget_usage_daily.input_tokens + excluded.input_tokens
    `.execute(test.db);
  }
}

const range = (from: number, to: number, month: string, tokens: number) =>
  Array.from({ length: to - from + 1 }, (_, index): [string, number] => [
    `${month}-${String(from + index).padStart(2, '0')}`,
    tokens,
  ]);

it('projects month-end usage from the trailing week across month boundaries (UTC)', async () => {
  // A quiet last week of February, March 1st, a quiet last week of March and a
  // busy March 31st.
  await ledger([
    ...range(22, 28, '2026-02', 700),
    ['2026-03-01', 1000],
    ...range(24, 30, '2026-03', 700),
    ['2026-03-31', 100_000],
  ]);
  const rates = { inputUsd: 2, outputUsd: 10 };

  // March 1st: the trailing week is February's; 30 full days are left.
  const first = await usageTrends(test.db, organization, rates, new Date('2026-03-01T10:00:00Z'));
  expect(first.calendar).toEqual({ month: '2026-03-01', day: '2026-03-01', daysLeft: 30 });
  expect(first.trends.get(`member/${owner.id}`)).toEqual({
    forecastTokens: String(1000 + 700 * 30),
    forecastUsd: String(((1000 + 700 * 30) * 2) / 1_000_000),
    dailyAverageTokens: '700',
    dayTokens: '1000',
    spike: false,
  });

  // March 31st: no day is left, the forecast is the month to date, and the
  // day is a spike (over 3 times 700 and over the minimum).
  const last = await usageTrends(test.db, organization, null, new Date('2026-03-31T23:59:00Z'));
  expect(last.calendar.daysLeft).toBe(0);
  expect(last.trends.get(`organization/${organization}`)).toEqual({
    forecastTokens: String(1000 + 7 * 700 + 100_000),
    forecastUsd: null,
    dailyAverageTokens: '700',
    dayTokens: '100000',
    spike: true,
  });

  // A leap-year February 29th leaves no day either.
  const leap = await usageTrends(test.db, organization, null, new Date('2028-02-29T12:00:00Z'));
  expect(leap.calendar).toEqual({ month: '2028-02-01', day: '2028-02-29', daysLeft: 0 });
});

it("forecasts the tiles' month in the organization's time zone", async () => {
  const fact = async (bucket: string, tokens: number) => {
    await sql`
      insert into usage_facts (bucket, source, organization_id, user_id, input_tokens, turns, last_at)
      values (${bucket}::timestamptz, 'turn', ${organization}, ${owner.id}, ${tokens}, 1,
        ${bucket}::timestamptz)
    `.execute(test.db);
  };
  await fact('2026-03-31T21:45:00Z', 7000); // 23:45 in Paris on March 31st
  await fact('2026-03-31T22:00:00Z', 500); // 00:00 in Paris on April 1st
  // 00:30 in Paris on April 1st: 29 full days are left in April.
  const now = new Date('2026-03-31T22:30:00Z');
  const paris = await monthForecast(test.db, organization, sql`true`, null, 'Europe/Paris', now);
  expect(paris).toEqual({
    month: '2026-04',
    monthTokens: '500',
    forecastTokens: String(500 + 1000 * 29),
    forecastUsd: null,
    dailyAverageTokens: '1000',
    daysLeft: 29,
  });
  // The same instant is still March 31st in UTC: both facts are this month's.
  const utc = await monthForecast(test.db, organization, sql`true`, null, 'UTC', now);
  expect(utc).toMatchObject({ month: '2026-03', monthTokens: '7500', daysLeft: 0 });
});

it('alerts admins once per scope and period about forecasts and spikes', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const back = (days: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  // A steady 10k a day for a week, then 200k today.
  await ledger([...[1, 2, 3, 4, 5, 6, 7].map((days): [string, number] => [back(days), 10_000])]);
  await ledger([[today, 200_000]]);
  const limited = await test.api.request(
    'PUT',
    `${budgetUsagePath(organization)}/limits/member/${owner.id}`,
    { ...blank, monthlyTokens: 250_000 },
  );
  expect(limited.status).toBe(204);

  const rollups = test.server.app.get(BudgetRollups);
  await rollups.alert();
  await rollups.alert();

  const alerts = async (userId: string) =>
    (
      await sql<{ type: string; dedupe_key: string; description: string }>`
        select type, dedupe_key, description from notifications
        where user_id = ${userId} and type in ('usage_forecast', 'usage_spike')
        order by type, dedupe_key
      `.execute(test.db)
    ).rows;
  const sent = await alerts(owner.id);
  // The member's forecast passes its limit; the member and the organization spike.
  expect(sent.map(({ type, dedupe_key }) => [type, JSON.parse(dedupe_key) as unknown])).toEqual([
    ['usage_forecast', [organization, 'member', owner.id, today.slice(0, 7), 'forecast']],
    ['usage_spike', [organization, 'member', owner.id, today, 'spike']],
    ['usage_spike', [organization, 'organization', organization, today, 'spike']],
  ]);
  expect(sent[0]?.description).toMatch(
    /^At the current pace, the member will reach [\d.]+K tokens by the end of \d{4}-\d\d \(UTC\), over its limit of 250K tokens\.$/,
  );
  expect(sent[1]?.description).toBe(
    `The member used 200K tokens on ${today} (UTC), more than 3 times its daily average of 10K.`,
  );
  // Members who are not admins are not alerted.
  expect(await alerts(member.id)).toEqual([]);
  // Each alert opens the usage page filtered on its scope.
  const listed = NotificationListSchema.parse(await test.api.json('GET', '/api/notifications'));
  const links = listed.notifications
    .filter(({ type }) => type === 'usage_forecast' || type === 'usage_spike')
    .map(({ type, link }) => [type, link])
    .sort();
  expect(links).toEqual([
    ['usage_forecast', `${BUDGETS_SETTINGS_PAGE_PATH}?member=${owner.id}`],
    ['usage_spike', BUDGETS_SETTINGS_PAGE_PATH],
    ['usage_spike', `${BUDGETS_SETTINGS_PAGE_PATH}?member=${owner.id}`],
  ]);
});

it('never alerts deactivated admins, and stops their queued alerts', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const back = (days: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  const spikeOf = async (userId: string) => {
    await ledger(
      [...[1, 2, 3, 4, 5, 6, 7].map((days): [string, number] => [back(days), 10_000])],
      userId,
    );
    await ledger([[today, 200_000]], userId);
  };
  await sql`update organization_members set role = 'admin'
    where organization_id = ${organization} and user_id = ${member.id}`.execute(test.db);
  await spikeOf(owner.id);
  const rollups = test.server.app.get(BudgetRollups);
  await rollups.alert();
  const received = async (userId: string) =>
    (
      await sql<{ id: string; dedupe_key: string }>`
        select id, dedupe_key from notifications
        where user_id = ${userId} and type = 'usage_spike' order by dedupe_key
      `.execute(test.db)
    ).rows;
  // An active admin is alerted like the owner.
  expect(await received(member.id)).toHaveLength(2);

  // Removing the admin deactivates the account and keeps the membership row.
  await sql`update users set disabled_at = now() where id = ${member.id}`.execute(test.db);
  await spikeOf(member.id);
  await rollups.alert();
  expect(await received(member.id)).toHaveLength(2);
  const ownerAlerts = await received(owner.id);
  expect(ownerAlerts.map(({ dedupe_key }) => (JSON.parse(dedupe_key) as string[])[2])).toContain(
    member.id,
  );

  // Queued alerts already raised for them no longer pass the delivery check.
  const deliverable = async (userId: string) =>
    (
      await test.db
        .selectFrom('notifications')
        .select('id')
        .where('user_id', '=', userId)
        .where(usageAlertDeliverable())
        .execute()
    ).length;
  expect(await deliverable(member.id)).toBe(0);
  expect(await deliverable(owner.id)).toBe(ownerAlerts.length);
});

it('delivers a queued usage alert by push to an active admin only', async () => {
  await sql`update organization_members set role = 'admin'
    where organization_id = ${organization} and user_id = ${member.id}`.execute(test.db);
  const today = new Date().toISOString().slice(0, 10);
  const back = (days: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
  await ledger([...[1, 2, 3, 4, 5, 6, 7].map((days): [string, number] => [back(days), 10_000])]);
  await ledger([[today, 200_000]]);
  await test.server.app.get(BudgetRollups).alert();
  const alert = await test.db
    .selectFrom('notifications')
    .select('id')
    .where('user_id', '=', member.id)
    .where('type', '=', 'usage_spike')
    .executeTakeFirstOrThrow();
  const subscription = {
    id: randomUUID(),
    user_id: member.id,
    endpoint: 'https://push.example.test/admin',
    p256dh: 'BPdummy',
    auth: 'dummy',
    revision: randomUUID(),
  };
  await test.db.insertInto('push_subscriptions').values(subscription).execute();
  const transport = test.server.app.get(PushTransport);
  const send = vi.spyOn(transport, 'send').mockResolvedValue(201);
  // The worker's job handler, as the queue runs it.
  const service: unknown = test.server.app.get(PushService);
  const push = service as {
    deliver(
      data: { notificationId: string; subscriptionId: string; revision: string },
      signal: AbortSignal,
    ): Promise<void>;
  };
  const job = {
    notificationId: alert.id,
    subscriptionId: subscription.id,
    revision: subscription.revision,
  };
  await push.deliver(job, new AbortController().signal);
  expect(send).toHaveBeenCalledTimes(1);

  // Deactivated before the queued job runs: nothing is sent.
  await sql`update users set disabled_at = now() where id = ${member.id}`.execute(test.db);
  await push.deliver(job, new AbortController().signal);
  expect(send).toHaveBeenCalledTimes(1);
  send.mockRestore();
});

it('alerts a forecast before the first usage of the day', async () => {
  // 100k a day over February's last week, nothing yet on March 1st.
  await ledger(range(22, 28, '2026-02', 100_000));
  const limited = await test.api.request(
    'PUT',
    `${budgetUsagePath(organization)}/limits/organization/${organization}`,
    { ...blank, monthlyTokens: 1_000_000 },
  );
  expect(limited.status).toBe(204);
  await test.server.app.get(BudgetRollups).alert(new Date('2026-03-01T00:30:00Z'));
  const { rows } = await sql<{ dedupe_key: string }>`
    select dedupe_key from notifications where user_id = ${owner.id} and type = 'usage_forecast'
  `.execute(test.db);
  expect(rows.map(({ dedupe_key }) => JSON.parse(dedupe_key) as unknown)).toEqual([
    [organization, 'organization', organization, '2026-03', 'forecast'],
  ]);
});
