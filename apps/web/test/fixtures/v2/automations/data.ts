import {
  ArtifactPageSchema,
  ArtifactSchema,
  AutomationListSchema,
  AutomationRunPageSchema,
  AutomationRunSchema,
  SchedulePreviewSchema,
  type AutomationRun,
} from '@app/protocol';
import { fixtureId, fixtureTime } from '../shared/ids.ts';
import { project } from '../shared/project.ts';
import { workerBySlug } from '../shared/sessions.ts';

const elf = workerBySlug('elf-run').summary.id;
const trails = workerBySlug('star-trails').summary.id;
const bauble = workerBySlug('christmas-bauble').summary.id;
const radar = workerBySlug('speed-trap').summary.id;
const automationId = (index: number) => fixtureId(60, index);

function run(
  index: number,
  minute: number,
  fields: Pick<AutomationRun, 'status' | 'reason' | 'sessionId'> &
    Partial<Pick<AutomationRun, 'trigger'>>,
  offset = 0,
) {
  return AutomationRunSchema.parse({
    id: fixtureId(61, index * 100 + offset),
    automationId: automationId(index),
    trigger: 'schedule',
    scheduledFor: fixtureTime(minute),
    startedAt: fixtureTime(minute, 5),
    finishedAt: fields.status === 'running' ? null : fixtureTime(minute + 1),
    message: null,
    ...fields,
  });
}

const nightly = run(3, -1020, { status: 'succeeded', reason: null, sessionId: elf });

/** Newest-first fixture history with a second page and runs whose sessions were deleted. */
export const histories: Record<string, AutomationRun[]> = {
  [automationId(1)]: [
    run(1, 120, { status: 'running', reason: null, sessionId: trails }),
    run(1, 90, { status: 'skipped', reason: 'previous_run_active', sessionId: null }, 1),
  ],
  [automationId(2)]: [
    run(2, 110, { status: 'failed', reason: 'turn_failed', sessionId: bauble, trigger: 'manual' }),
    run(
      2,
      7,
      { status: 'skipped', reason: 'minimum_interval', sessionId: null, trigger: 'manual' },
      1,
    ),
    run(2, 0, { status: 'cancelled', reason: 'stopped', sessionId: bauble }, 2),
  ],
  [automationId(3)]: [
    nightly,
    ...Array.from({ length: 20 }, (_, i) =>
      run(3, -1020 - (i + 1) * 1440, { status: 'succeeded', reason: null, sessionId: null }, i + 1),
    ),
  ],
  [automationId(4)]: [
    run(4, -1380, { status: 'skipped', reason: 'project_archived', sessionId: null }),
  ],
};

const schedules = [
  {
    name: 'Check pending reviews',
    cron: '*/30 * * * *',
    enabled: true,
    prompt: 'Summarize pending reviews and their latest checks.',
    next: 150,
  },
  {
    name: 'Forensics verification',
    cron: '0 */6 * * *',
    enabled: true,
    prompt: 'Check the evidence files for missing timestamps.',
    next: 420,
  },
  {
    name: 'Nightly triage',
    cron: '0 6 * * *',
    enabled: true,
    prompt: 'Summarize the open issues from the last day.',
    next: 420,
  },
  {
    name: 'Review challenge translations and update the incomplete handoff notes for the next round',
    cron: '0 9 * * 1-5',
    enabled: false,
    prompt: 'Collect missing translations in one handoff note.',
    next: null,
  },
  {
    name: 'Weekly challenge digest',
    cron: '0 10 * * 1',
    enabled: true,
    prompt: 'Write a digest of challenge progress to share with the team.',
    next: 4980,
  },
];

/** Five schema-validated schedules for the sample project. */
export const automations = AutomationListSchema.parse(
  schedules.map((row, i) => {
    const id = automationId(i + 1);
    return {
      id,
      name: row.name,
      projectId: project.id,
      schedule: { cron: row.cron, timeZone: 'Europe/Paris' },
      prompt: row.prompt,
      agent: i === 1 ? { driver: 'codex' } : {},
      enabled: row.enabled,
      nextRunAt: row.next === null ? null : fixtureTime(row.next),
      lastRun: histories[id]?.[0] ?? null,
      createdAt: fixtureTime(-4000),
      updatedAt: fixtureTime(-300),
    };
  }),
);

/** Default next three occurrences of the editor's 06:00 Paris schedule. */
export const preview = SchedulePreviewSchema.parse({
  nextRuns: [420, 1860, 3300].map((minute) => fixtureTime(minute)),
});

const assetRows = [
  ['triage.md', 'text/markdown', 1834, elf],
  ['star-trails-analysis.csv', 'text/csv', 15426, trails],
  ['radar-crop.webp', 'image/webp', 279140, radar],
  ['reflection-evidence.png', 'image/png', 1843200, bauble],
  ['elf-footing.gpx', 'application/gpx+xml', 21982, elf],
  [
    'challenge-evidence-with-original-metadata-and-verified-timestamps-for-the-final-review.zip',
    'application/zip',
    8237104,
    bauble,
  ],
  ['radar-frame-metadata.json', 'application/json', 774, radar],
  ['repro-steps.txt', 'text/plain', 290, elf],
  ['observation-map.svg', 'image/svg+xml', 6048, trails],
  ['timing-comparison.pdf', 'application/pdf', 43712, radar],
  ['star-trails-draft.html', 'text/html', 6025, trails],
  ['reflectivity-sample.bin', 'application/octet-stream', 94201840, bauble],
] as const;

/** Twelve artifact metadata records covering text, documents, media and archives. */
export const assets = assetRows.map(([name, mediaType, size, sessionId], i) =>
  ArtifactSchema.parse({
    id: fixtureId(62, i + 1),
    name,
    mediaType,
    size,
    sessionId,
    projectId: project.id,
    sha256: '9f2c'.repeat(16),
    createdAt: fixtureTime(118 - i * 19),
  }),
);

/** Static DTO samples checked by the shared fixture validation. */
export const samples = [
  { name: 'automations', schema: AutomationListSchema, value: automations },
  { name: 'automation preview', schema: SchedulePreviewSchema, value: preview },
  {
    name: 'automation history',
    schema: AutomationRunPageSchema,
    value: { runs: histories[nightly.automationId], hasMore: false },
  },
  { name: 'artifacts', schema: ArtifactPageSchema, value: { artifacts: assets, hasMore: false } },
];
