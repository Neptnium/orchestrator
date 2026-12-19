import { WorkerReportSchema, type WorkerReport, type WorkerReportState } from '@app/protocol';
import { FIXTURE_NOW_MINUTES, fixtureId, fixtureTime } from './ids.ts';

const notes: Readonly<Record<WorkerReportState, string>> = {
  checkpoint: 'Workspace prepared and the focused checks pass.',
  needs_input: 'Which submission limit should apply to existing challenges?',
  stuck: 'The test service did not start after two attempts.',
  blocked: 'The sandbox needs permission to fetch the test fixtures.',
  waiting: 'The pull request is open and CI is running.',
  done: 'The change is ready. Unit and integration checks passed.',
};

/** Schema-validated examples of every worker report state, oldest first. */
export const reportFixtures: readonly WorkerReport[] = (
  Object.entries(notes) as [WorkerReportState, string][]
).map(([state, note], index) =>
  WorkerReportSchema.parse({
    id: fixtureId(4, 800 + index),
    state,
    note,
    createdAt: fixtureTime(FIXTURE_NOW_MINUTES - 15 + index * 2),
    ...(state === 'waiting' ? { waitingForMs: 30 * 60_000 } : {}),
    ...(state === 'waiting' || state === 'done'
      ? { prUrl: 'https://git.example.com/team/challenges/pull/95' }
      : {}),
  }),
);
