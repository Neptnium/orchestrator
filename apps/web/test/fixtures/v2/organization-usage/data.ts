import {
  BUDGET_USAGE_NO_ACCOUNT,
  type AgentDriverId,
  type AgentKeyProvider,
  type BudgetAccountPlan,
  type BudgetRates,
  type BudgetUsage,
  type BudgetUsageAccountOption,
  type BudgetUsageBreakdownRow,
  type BudgetUsageGroup,
} from '@app/protocol';
import { account } from '../auth/account.ts';
import { team } from '../organizations/data.ts';
import { fixtureId, fixtureTime, FIXTURE_NOW_MINUTES } from '../shared/ids.ts';

/** Month the usage fixtures cover (the fixture clock's month). */
export const usageMonth = '2026-12';

/** Projects of the usage report. */
export const usageProjects = [
  { id: fixtureId(5, 41), label: 'Checkout service' },
  { id: fixtureId(5, 42), label: 'Docs site' },
] as const;

/** Members of the usage report: the signed-in account and a teammate. */
export const usageMembers = [
  { id: account.id, label: account.email },
  { id: fixtureId(1, 25), label: 'alex@example.com' },
] as const;

/** Agent accounts with usage, as the filter lists them. */
export const usageAccounts: readonly BudgetUsageAccountOption[] = [
  { id: fixtureId(25, 2), label: 'Codex review bot', driver: 'codex', provider: null },
  { id: fixtureId(25, 3), label: 'Team API key', driver: 'claude-code', provider: 'anthropic' },
  { id: fixtureId(25, 1), label: 'Team Max', driver: 'claude-code', provider: null },
];

/** Organization rates: blended USD per million tokens. */
export const usageRates: BudgetRates = { inputUsd: 3, outputUsd: 15 };

const hours = (count: number) => fixtureTime(FIXTURE_NOW_MINUTES + count * 60);

/** Plan limits recorded for the organization's subscription accounts. */
export const usagePlans: readonly BudgetAccountPlan[] = [
  {
    accountId: fixtureId(25, 1),
    planLabel: 'Max 20x',
    reportedAt: fixtureTime(110),
    meters: [
      {
        meterId: 'five_hour',
        label: 'Current session',
        model: null,
        windowSeconds: 18_000,
        usedPercent: 46,
        resetsAt: hours(3),
        status: 'ok',
      },
      {
        meterId: 'seven_day',
        label: 'Weekly limit',
        model: null,
        windowSeconds: 604_800,
        usedPercent: 71,
        resetsAt: hours(50),
        status: 'warning',
      },
    ],
  },
  {
    accountId: fixtureId(25, 2),
    planLabel: 'Pro',
    reportedAt: fixtureTime(90),
    meters: [
      {
        meterId: 'codex/primary',
        label: '5h limit',
        model: null,
        windowSeconds: 18_000,
        usedPercent: 12,
        resetsAt: hours(4),
        status: 'ok',
      },
      {
        meterId: 'codex/secondary',
        label: 'Weekly limit',
        model: null,
        windowSeconds: 604_800,
        usedPercent: 93,
        resetsAt: hours(20),
        status: 'warning',
      },
    ],
  },
];

/** One fine-grained source row the mock aggregates like the server. */
export interface UsageRecord {
  day: number;
  projectId: string;
  memberId: string;
  model: string | null;
  accountId: string | null;
  driver: AgentDriverId;
  input: number;
  output: number;
  turns: number;
  requests: number;
}

const [checkout, docs] = usageProjects;
const [me, alex] = usageMembers;
const [codexBot, apiKey, teamMax] = usageAccounts;

/** The month's sources: subscription turns, gateway requests and server-credential usage. */
export const usageRecords: readonly UsageRecord[] = [1, 2, 3, 4, 7, 8, 9, 10].flatMap((day) => [
  {
    day,
    projectId: checkout.id,
    memberId: me.id,
    model: 'claude-opus-4-5',
    accountId: teamMax?.id ?? null,
    driver: 'claude-code',
    input: 182_000 + day * 4_100,
    output: 41_000 + day * 900,
    turns: 9 + (day % 4),
    requests: 0,
  },
  {
    day,
    projectId: docs.id,
    memberId: alex.id,
    model: 'claude-sonnet-4-5',
    accountId: apiKey?.id ?? null,
    driver: 'claude-code',
    input: 96_000 + day * 2_300,
    output: 18_500 + day * 420,
    turns: 0,
    requests: 31 + day,
  },
  {
    day,
    projectId: checkout.id,
    memberId: alex.id,
    model: 'gpt-5-codex',
    accountId: codexBot?.id ?? null,
    driver: 'codex',
    input: 64_000 + day * 1_700,
    output: 12_000 + day * 260,
    turns: 4 + (day % 3),
    requests: 0,
  },
  ...(day % 3 === 0
    ? [
        {
          day,
          projectId: docs.id,
          memberId: me.id,
          model: null,
          accountId: null,
          driver: 'opencode' as const,
          input: 8_400,
          output: 2_100,
          turns: 2,
          requests: 0,
        },
      ]
    : []),
]);

/** Many models and accounts with long names, for the long-content state. */
export const longUsageRecords: readonly UsageRecord[] = Array.from({ length: 24 }, (_, index) => ({
  day: 1 + (index % 10),
  projectId: index % 2 === 0 ? checkout.id : docs.id,
  memberId: index % 3 === 0 ? me.id : alex.id,
  model: `vendor-experimental-research-preview-model-with-a-very-long-name-${String(index + 1)}`,
  accountId: null,
  driver: index % 2 === 0 ? 'claude-code' : 'codex',
  input: 400_000 - index * 15_000,
  output: 90_000 - index * 3_000,
  turns: 30 - index,
  requests: index,
}));

/** Query of the mock route, read from its search parameters. */
export interface UsageMockQuery {
  month: string;
  period: 'day' | 'month';
  groupBy: BudgetUsageGroup;
  projectId: string | null;
  memberId: string | null;
  model: string | null;
  accountId: string | null;
}

interface Sums {
  input: number;
  output: number;
  turns: number;
  requests: number;
}

function counters(sums: Sums, rates: BudgetRates | null) {
  return {
    inputTokens: String(sums.input),
    outputTokens: String(sums.output),
    turns: String(sums.turns),
    requests: String(sums.requests),
    estimatedUsd:
      rates === null
        ? null
        : String((sums.input * rates.inputUsd + sums.output * rates.outputUsd) / 1_000_000),
  };
}

function sum<K>(records: readonly UsageRecord[], key: (record: UsageRecord) => K) {
  const groups = new Map<string, { key: K; sums: Sums }>();
  for (const record of records) {
    const id = JSON.stringify(key(record));
    const group = groups.get(id) ?? {
      key: key(record),
      sums: { input: 0, output: 0, turns: 0, requests: 0 },
    };
    group.sums.input += record.input;
    group.sums.output += record.output;
    group.sums.turns += record.turns;
    group.sums.requests += record.requests;
    groups.set(id, group);
  }
  return [...groups.values()].sort(
    (a, b) => b.sums.input + b.sums.output - (a.sums.input + a.sums.output),
  );
}

const unlimited = {
  monthlyTokens: null,
  monthlyUsd: null,
  dailyTokens: null,
  dailyUsd: null,
  softPercent: 80,
  concurrentSessions: null,
  concurrentSandboxes: null,
};

/**
 * Builds the report the server would return for a query over some sources.
 * @param query - Month, period, grouping and filters.
 * @param source - The month's sources.
 * @returns A report valid against `BudgetUsageSchema`.
 */
export function usageReport(
  query: UsageMockQuery,
  source: readonly UsageRecord[] = usageRecords,
): BudgetUsage {
  const month = query.month === usageMonth ? source : [];
  const records = month.filter(
    (record) =>
      (query.projectId === null || record.projectId === query.projectId) &&
      (query.memberId === null || record.memberId === query.memberId) &&
      (query.model === null || record.model === query.model) &&
      (query.accountId === null ||
        record.accountId ===
          (query.accountId === BUDGET_USAGE_NO_ACCOUNT ? null : query.accountId)),
  );
  const date = (day: number) =>
    query.period === 'day' ? `${query.month}-${String(day).padStart(2, '0')}` : `${query.month}-01`;
  const accountOf = (id: string | null) => usageAccounts.find((option) => option.id === id);
  const rows: BudgetUsage['rows'] =
    query.groupBy !== 'scope'
      ? []
      : [
          ...sum(records, (record) => date(record.day)).map(({ key, sums }) => ({
            date: key,
            scope: 'organization' as const,
            id: team.id,
            label: team.name,
            ...counters(sums, usageRates),
          })),
          ...sum(records, (record) => [date(record.day), record.projectId] as const).map(
            ({ key: [day, id], sums }) => ({
              date: day,
              scope: 'project' as const,
              id,
              label: usageProjects.find((project) => project.id === id)?.label ?? null,
              ...counters(sums, usageRates),
            }),
          ),
          ...sum(records, (record) => [date(record.day), record.memberId] as const).map(
            ({ key: [day, id], sums }) => ({
              date: day,
              scope: 'member' as const,
              id,
              label: usageMembers.find((member) => member.id === id)?.label ?? null,
              ...counters(sums, usageRates),
            }),
          ),
        ].sort((a, b) => a.date.localeCompare(b.date));
  const breakdown: BudgetUsageBreakdownRow[] =
    query.groupBy === 'model'
      ? sum(records, (record) => [date(record.day), record.model] as const).map(
          ({ key: [day, model], sums }) => ({
            date: day,
            group: 'model',
            model,
            accountId: null,
            label: model,
            driver: null,
            provider: null,
            ...counters(sums, usageRates),
          }),
        )
      : query.groupBy === 'account'
        ? sum(
            records,
            (record) =>
              [
                date(record.day),
                record.accountId,
                record.accountId === null ? record.driver : null,
              ] as const,
          ).map(({ key: [day, accountId, driver], sums }) => {
            const option = accountOf(accountId);
            return {
              date: day,
              group: 'account',
              model: null,
              accountId,
              label: option?.label ?? null,
              driver: option?.driver ?? driver,
              provider: (option?.provider ?? null) satisfies AgentKeyProvider | null,
              ...counters(sums, usageRates),
            };
          })
        : [];
  breakdown.sort((a, b) => a.date.localeCompare(b.date));
  const listed = new Set(breakdown.map((row) => row.accountId));
  return {
    rates: usageRates,
    timeZone: 'Europe/Paris',
    groupBy: query.groupBy,
    rows,
    breakdown,
    plans:
      query.groupBy === 'account'
        ? usagePlans.filter(({ accountId }) => listed.has(accountId))
        : [],
    facets: {
      models: [...new Set(month.flatMap(({ model }) => (model === null ? [] : [model])))].sort(),
      accounts: usageAccounts.filter(({ id }) => month.some((record) => record.accountId === id)),
    },
    targets: [
      { scope: 'organization' as const, id: team.id, label: team.name },
      ...usageMembers.map(({ id, label }) => ({ scope: 'member' as const, id, label })),
      ...usageProjects.map(({ id, label }) => ({ scope: 'project' as const, id, label })),
    ].map((target) => ({
      ...target,
      limits: unlimited,
      activeSessions: 1,
      activeSandboxes: 1,
      windows: null,
    })),
  };
}
