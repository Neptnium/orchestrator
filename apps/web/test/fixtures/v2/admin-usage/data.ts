import {
  type BudgetLimits,
  type BudgetTarget,
  type UsageCounters,
  type UsageInsights,
  type UsageInsightsQueryInput,
  type UsageStack,
  usageInsightsSearch,
} from '@app/protocol';
import { team } from '../organizations/data.ts';
import {
  longUsageRecords,
  type UsageRecord,
  usageAccounts,
  usageMembers,
  usagePlans,
  usageProjects,
  usageRates,
  usageRecords,
} from '../organization-usage/data.ts';
import { fixtureId, fixtureTime } from '../shared/ids.ts';

/** The fixtures' "today" in the organization's time zone (Paris, an hour after midnight). */
export const usageToday = '2026-12-11';

/** Report time zone of the fixture organization. */
export const usageTimeZone = 'Europe/Paris';

const none: BudgetLimits = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: 80,
  concurrentSessions: null,
  concurrentSandboxes: null,
};

const windows = (dayTokens: number, monthTokens: number, average = monthTokens / 10) => ({
  dayTokens: String(dayTokens),
  dayUsd: ((dayTokens * 6) / 1_000_000).toFixed(4),
  monthTokens: String(monthTokens),
  monthUsd: ((monthTokens * 6) / 1_000_000).toFixed(4),
  dayResetsAt: '2026-12-12T00:00:00Z',
  monthResetsAt: '2027-01-01T00:00:00Z',
  // Month to date plus the daily average for the 20 days left after the 11th.
  forecastTokens: String(monthTokens + average * USAGE_DAYS_LEFT),
  forecastUsd: (((monthTokens + average * USAGE_DAYS_LEFT) * 6) / 1_000_000).toFixed(4),
  dailyAverageTokens: String(average),
  spike: dayTokens >= 50_000 && dayTokens > 3 * average,
});

/** Full days left in December after the fixtures' "today", the 11th. */
export const USAGE_DAYS_LEFT = 20;

const [me, alex] = usageMembers;
const [codexBot, apiKey] = usageAccounts;

/**
 * Editable scopes: a member near a daily limit, a shared key whose forecast
 * passes its monthly limit, and an exceeded account that spikes today.
 */
export const usageTargets: readonly BudgetTarget[] = [
  {
    scope: 'organization',
    id: team.id,
    label: team.name,
    limits: { ...none, monthlyUsd: 500, concurrentSessions: 40 },
    activeSessions: 6,
    activeSandboxes: 4,
    windows: windows(612_000, 6_480_000),
  },
  ...usageProjects.map(({ id, label }) => ({
    scope: 'project' as const,
    id,
    label,
    limits: none,
    activeSessions: 3,
    activeSandboxes: 2,
    windows: windows(300_000, 3_200_000),
  })),
  ...usageMembers.map(({ id, label }) => ({
    scope: 'member' as const,
    id,
    label,
    limits: id === alex.id ? { ...none, dailyTokens: 400_000 } : none,
    activeSessions: 3,
    activeSandboxes: 2,
    windows: windows(id === alex.id ? 348_000 : 264_000, 3_100_000),
  })),
  ...usageAccounts.map(({ id, label }) => ({
    scope: 'agent_account' as const,
    id,
    label,
    limits:
      id === apiKey?.id
        ? { ...none, monthlyUsd: 25 }
        : id === codexBot?.id
          ? { ...none, dailyTokens: 100_000 }
          : none,
    activeSessions: 0,
    activeSandboxes: 0,
    // The Codex bot spikes today; the API key's pace passes its $25 a month.
    windows:
      id === codexBot?.id ? windows(104_000, 2_400_000, 30_000) : windows(150_000, 2_400_000),
  })),
];

/** Session titles of the top sessions table, by project and member. */
const sessionTitles = [
  'Fix flaky checkout retries',
  'Write the onboarding guide',
  'Migrate payments to the new API',
  'Review the docs navigation',
];

/** Range of a query, as the server resolves it in Paris. */
export function usageRangeOf(query: UsageInsightsQueryInput): { from: string; to: string } {
  if (query.preset === undefined && query.from !== undefined && query.to !== undefined)
    return { from: query.from, to: query.to };
  switch (query.preset) {
    case '7d':
      return { from: '2026-12-05', to: usageToday };
    case '30d':
      return { from: '2026-11-12', to: usageToday };
    case 'month':
      return { from: '2026-12-01', to: usageToday };
    default:
      return { from: usageToday, to: usageToday };
  }
}

const dateOf = (day: number) => `2026-12-${String(day).padStart(2, '0')}`;

function sum(records: readonly UsageRecord[]): UsageCounters & { tokens: number } {
  const input = records.reduce((total, record) => total + record.input, 0);
  const output = records.reduce((total, record) => total + record.output, 0);
  const requests = records.reduce((total, record) => total + record.requests, 0);
  const cacheRead = records.reduce(
    (total, record) => total + (record.requests > 0 ? Math.round(record.input * 0.4) : 0),
    0,
  );
  return {
    inputTokens: String(input),
    outputTokens: String(output),
    cacheReadTokens: String(cacheRead),
    cacheWriteTokens: String(Math.round(cacheRead / 8)),
    turns: String(records.reduce((total, record) => total + record.turns, 0)),
    requests: String(requests),
    estimatedUsd: (
      (input * usageRates.inputUsd + output * usageRates.outputUsd) /
      1_000_000
    ).toFixed(4),
    tokens: input + output,
  };
}

function counters(records: readonly UsageRecord[]): UsageCounters {
  const { tokens: _tokens, ...rest } = sum(records);
  return rest;
}

function group<K>(records: readonly UsageRecord[], key: (record: UsageRecord) => K) {
  const groups = new Map<K, UsageRecord[]>();
  for (const record of records)
    groups.set(key(record), [...(groups.get(key(record)) ?? []), record]);
  return [...groups.entries()].sort(([, a], [, b]) => sum(b).tokens - sum(a).tokens);
}

const sessionKey = (record: UsageRecord) =>
  `${record.projectId}|${record.memberId}|${record.model ?? ''}`;
const sessionIds = new Map<string, string>();
const sessionOf = (record: UsageRecord) => {
  const key = sessionKey(record);
  if (!sessionIds.has(key)) sessionIds.set(key, fixtureId(26, sessionIds.size + 1));
  return sessionIds.get(key) ?? '';
};
const distinct = (records: readonly UsageRecord[], key: (record: UsageRecord) => string) =>
  String(new Set(records.map(key)).size);

const stackKey: Readonly<Record<UsageStack, (record: UsageRecord) => string>> = {
  provider: (record) => record.driver,
  model: (record) => record.model ?? 'none',
  member: (record) => record.memberId,
  project: (record) => record.projectId,
};

const stackName = (stackBy: UsageStack, key: string) =>
  stackBy === 'member'
    ? (usageMembers.find(({ id }) => id === key)?.label ?? key)
    : stackBy === 'project'
      ? (usageProjects.find(({ id }) => id === key)?.label ?? key)
      : key;

/**
 * Aggregates the sample records like the server's insights.
 * @param query - Range, stacking and filters.
 * @param source - Records to aggregate; the sample month by default.
 * @returns A schema-valid report.
 */
export function usageInsights(
  query: UsageInsightsQueryInput,
  source: readonly UsageRecord[] = usageRecords,
): UsageInsights {
  const { from, to } = usageRangeOf(query);
  const stackBy = query.stackBy ?? 'provider';
  const inRange = source.filter(({ day }) => dateOf(day) >= from && dateOf(day) <= to);
  const records = inRange.filter(
    (record) =>
      (query.projectId === undefined || record.projectId === query.projectId) &&
      (query.memberId === undefined || record.memberId === query.memberId) &&
      (query.provider === undefined || record.driver === query.provider) &&
      (query.model === undefined || record.model === query.model) &&
      (query.accountId === undefined ||
        (query.accountId === 'none'
          ? record.accountId === null
          : record.accountId === query.accountId)),
  );
  const totals = (list: readonly UsageRecord[]) => ({
    ...counters(list),
    sessions: distinct(list, sessionOf),
    activeMembers: distinct(list, ({ memberId }) => memberId),
  });
  const granularity = from === to ? 'hour' : 'day';
  const buckets: string[] = [];
  if (granularity === 'hour') {
    for (let hour = 0; hour < 24; hour++)
      buckets.push(`${from}T${String(hour).padStart(2, '0')}:00`);
  } else {
    for (let day = Date.parse(`${from}T00:00:00Z`); ; day += 86_400_000) {
      const date = new Date(day).toISOString().slice(0, 10);
      if (date > to) break;
      buckets.push(date);
    }
  }
  const stacks = group(records, stackKey[stackBy]).map(([key]) => ({
    key,
    label: stackName(stackBy, key),
  }));
  const series = group(records, (record) => `${dateOf(record.day)}|${stackKey[stackBy](record)}`)
    .map(([key, list]) => {
      const [bucket = '', stack = ''] = key.split('|');
      const { tokens, turns, estimatedUsd } = sum(list);
      return { bucket, key: stack, tokens: String(tokens), turns, estimatedUsd };
    })
    .sort((a, b) => a.bucket.localeCompare(b.bucket) || a.key.localeCompare(b.key));
  const lastActive = (list: readonly UsageRecord[]) =>
    fixtureTime(-24 * 60 * (10 - Math.max(...list.map(({ day }) => day))));
  const filtered = source.filter(
    (record) =>
      (query.projectId === undefined || record.projectId === query.projectId) &&
      (query.memberId === undefined || record.memberId === query.memberId) &&
      (query.provider === undefined || record.driver === query.provider) &&
      (query.model === undefined || record.model === query.model) &&
      (query.accountId === undefined ||
        (query.accountId === 'none'
          ? record.accountId === null
          : record.accountId === query.accountId)),
  );
  const monthTokens = sum(filtered.filter(({ day }) => day <= 11)).tokens;
  const average = Math.round(sum(filtered.filter(({ day }) => day >= 4 && day <= 10)).tokens / 7);
  const forecastTokens = monthTokens + average * USAGE_DAYS_LEFT;
  return {
    forecast: {
      month: '2026-12',
      monthTokens: String(monthTokens),
      forecastTokens: String(forecastTokens),
      forecastUsd: ((forecastTokens * 6) / 1_000_000).toFixed(2),
      dailyAverageTokens: String(average),
      daysLeft: USAGE_DAYS_LEFT,
    },
    timeZone: usageTimeZone,
    preset: query.preset ?? null,
    from,
    to,
    granularity,
    stackBy,
    rates: usageRates,
    totals: totals(records),
    previous: totals(source.filter(({ day }) => day <= 4)),
    buckets,
    stacks,
    series,
    members: group(records, ({ memberId }) => memberId).map(([id, list]) => ({
      id,
      label: usageMembers.find((member) => member.id === id)?.label ?? null,
      name: id === me.id ? 'Sam Rivera' : 'Alex Moreau',
      ...counters(list),
      sessions: distinct(list, sessionOf),
      lastActiveAt: lastActive(list),
    })),
    accounts: group(records, ({ accountId, driver }) => accountId ?? `none:${driver}`).map(
      ([key, list]) => {
        const option = usageAccounts.find(({ id }) => id === key);
        return {
          accountId: option?.id ?? null,
          label: option?.label ?? null,
          driver: option?.driver ?? list[0]?.driver ?? null,
          provider: option?.provider ?? null,
          owner:
            option === undefined
              ? null
              : option.id === codexBot?.id
                ? ('personal' as const)
                : ('organization' as const),
          ...counters(list),
          members: distinct(list, ({ memberId }) => memberId),
          plan: usagePlans.find(({ accountId }) => accountId === option?.id) ?? null,
        };
      },
    ),
    projects: group(records, ({ projectId }) => projectId).map(([id, list]) => ({
      id,
      label: usageProjects.find((project) => project.id === id)?.label ?? null,
      ...counters(list),
      sessions: distinct(list, sessionOf),
      members: distinct(list, ({ memberId }) => memberId),
    })),
    models: group(records, ({ model }) => model).map(([model, list]) => ({
      model,
      driver: list[0]?.driver ?? null,
      ...counters(list),
      sessions: distinct(list, sessionOf),
    })),
    sessions: group(records, sessionOf)
      .slice(0, 25)
      .map(([id, list], index) => {
        const first = list[0];
        return {
          id,
          // The fourth is a teammate's private chat: counted, but not named.
          title: index === 3 ? null : (sessionTitles[index % sessionTitles.length] ?? null),
          visible: index !== 3,
          projectId: first?.projectId ?? null,
          projectLabel:
            usageProjects.find(({ id: project }) => project === first?.projectId)?.label ?? null,
          memberId: first?.memberId ?? '',
          memberLabel:
            usageMembers.find(({ id: member }) => member === first?.memberId)?.label ?? null,
          driver: first?.driver ?? null,
          ...counters(list),
          lastActiveAt: lastActive(list),
        };
      }),
    facets: {
      projects: usageProjects
        .filter(({ id }) => inRange.some((record) => record.projectId === id))
        .map(({ id, label }) => ({ id, label })),
      members: usageMembers
        .filter(({ id }) => inRange.some((record) => record.memberId === id))
        .map(({ id, label }) => ({ id, label })),
      accounts: usageAccounts.filter(({ id }) => inRange.some((record) => record.accountId === id)),
      providers: [...new Set(inRange.map(({ driver }) => driver))].sort(),
      models: [...new Set(inRange.flatMap(({ model }) => (model === null ? [] : [model])))].sort(),
    },
    targets: [...usageTargets],
  };
}

/** Long names: many models and accounts. */
export const longInsightsRecords = longUsageRecords;

/** Query string of the page's first request (last 30 days, by provider). */
export const initialInsightsSearch = usageInsightsSearch({ preset: '30d', stackBy: 'provider' });
