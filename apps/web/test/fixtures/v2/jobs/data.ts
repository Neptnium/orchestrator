import { AgentJobsSchema, type AgentJob, type AgentJobs } from '@app/protocol';
import { account } from '../auth/account.ts';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { workerBySlug } from '../shared/sessions.ts';

const none = { stopTurn: false, cancelPrompt: false, pauseAutomation: false };
const elf = workerBySlug('elf-run').summary;

function job(fields: Partial<AgentJob> & Pick<AgentJob, 'id' | 'group' | 'kind' | 'title'>) {
  return {
    detail: null,
    sessionId: elf.id,
    sessionRole: 'worker' as const,
    projectId: project.id,
    projectName: project.name,
    driver: 'claude-code' as const,
    personId: account.id,
    personName: 'Priya Natarajan',
    since: fixtureTime(FIXTURE_NOW_MINUTES - 12),
    pullRequestNumber: null,
    commandId: null,
    automationId: null,
    actions: none,
    ...fields,
  } satisfies AgentJob;
}

/** One job of every kind, with and without actions. */
export const sampleJobs: AgentJob[] = [
  job({
    id: `turn:${elf.id}`,
    group: 'running',
    kind: 'turn',
    title: 'pay-482-idempotency',
    detail: 'Run the payments test suite',
    since: fixtureTime(FIXTURE_NOW_MINUTES - 41),
    actions: { ...none, stopTurn: true },
  }),
  job({
    id: `turn:${fixtureId(2, 801)}`,
    group: 'running',
    kind: 'turn',
    title: 'deps/stripe-go-v82',
    detail: 'Edit go.mod',
    sessionId: fixtureId(2, 801),
    driver: 'codex',
    personId: fixtureId(1, 801),
    personName: 'Ahmed Haddad',
    since: fixtureTime(FIXTURE_NOW_MINUTES - 6),
  }),
  job({
    id: `turn:${fixtureId(2, 802)}`,
    group: 'running',
    kind: 'turn',
    title: 'Plan the Q1 migration',
    detail: 'List sessions',
    sessionId: fixtureId(2, 802),
    sessionRole: 'orchestrator',
    since: fixtureTime(FIXTURE_NOW_MINUTES - 3),
    actions: { ...none, stopTurn: true },
  }),
  job({
    id: `permission:${fixtureId(2, 803)}`,
    group: 'waiting',
    kind: 'permission',
    title: 'webhook-backoff',
    detail: 'Run pnpm publish --tag next',
    sessionId: fixtureId(2, 803),
    since: fixtureTime(FIXTURE_NOW_MINUTES - 2),
    actions: { ...none, stopTurn: true },
  }),
  job({
    id: `resource:${fixtureId(6, 801)}`,
    group: 'waiting',
    kind: 'resource',
    title: 'settlement-backfill',
    detail: 'Requests 8 vCPU · 16 GiB: the backfill needs more memory',
    sessionId: fixtureId(2, 804),
    driver: 'gemini-cli',
    personId: fixtureId(1, 801),
    personName: 'Ahmed Haddad',
    since: fixtureTime(FIXTURE_NOW_MINUTES - 1),
  }),
  job({
    id: `merge:${fixtureId(9, 801)}`,
    group: 'waiting',
    kind: 'merge',
    title: '#94 Make payment retries idempotent',
    detail: 'Asks to squash and merge: tests pass on staging',
    sessionId: fixtureId(2, 806),
    pullRequestNumber: 94,
    since: fixtureTime(FIXTURE_NOW_MINUTES - 7),
  }),
  job({
    id: `prompt:${fixtureId(4, 801)}`,
    group: 'queued',
    kind: 'prompt',
    title: 'Then open a pull request with the fix and ask for a review',
    detail: 'pay-482-idempotency',
    commandId: fixtureId(4, 801),
    since: fixtureTime(FIXTURE_NOW_MINUTES - 4),
    actions: { ...none, cancelPrompt: true },
  }),
  job({
    id: `automation_run:${fixtureId(7, 801)}`,
    group: 'scheduled',
    kind: 'automation_run',
    title: 'Nightly dependency triage',
    detail: 'Running',
    sessionId: fixtureId(2, 805),
    automationId: fixtureId(7, 801),
    since: fixtureTime(FIXTURE_NOW_MINUTES - 9),
    actions: { ...none, pauseAutomation: true },
  }),
  job({
    id: `automation:${fixtureId(7, 802)}`,
    group: 'scheduled',
    kind: 'automation_next',
    title: 'Hourly flaky test report',
    sessionId: null,
    sessionRole: null,
    driver: null,
    automationId: fixtureId(7, 802),
    since: fixtureTime(FIXTURE_NOW_MINUTES + 14),
  }),
  job({
    id: `review:${fixtureId(8, 801)}`,
    group: 'review',
    kind: 'review',
    title: '#482 Make payment retries idempotent',
    detail: 'Reviewing',
    driver: 'codex',
    since: fixtureTime(FIXTURE_NOW_MINUTES - 5),
  }),
];

/** The jobs page with one job of every kind. */
export const jobsFixture: AgentJobs = AgentJobsSchema.parse({
  jobs: sampleJobs,
  truncated: [],
  generatedAt: fixtureTime(FIXTURE_NOW_MINUTES),
});

/** Nothing running. */
export const emptyJobsFixture: AgentJobs = AgentJobsSchema.parse({
  jobs: [],
  truncated: [],
  generatedAt: fixtureTime(FIXTURE_NOW_MINUTES),
});

/**
 * A large organization: 1,000 running turns plus the sample jobs.
 * @returns The response.
 */
export function manyJobsFixture(): AgentJobs {
  const running = Array.from({ length: 1000 }, (_, index) =>
    job({
      id: `turn:${fixtureId(2, 10_000 + index)}`,
      group: 'running',
      kind: 'turn',
      title: `worker-${String(index + 1).padStart(4, '0')}`,
      detail: index % 2 === 0 ? 'Run the test suite' : 'Edit src/index.ts',
      sessionId: fixtureId(2, 10_000 + index),
      since: fixtureTime(FIXTURE_NOW_MINUTES - 1 - (index % 90)),
    }),
  );
  return AgentJobsSchema.parse({ ...jobsFixture, jobs: [...running, ...sampleJobs] });
}
