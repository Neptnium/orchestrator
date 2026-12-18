import { ProjectSchema, SessionSummarySchema } from '@app/protocol';
import { FIXTURE_NOW, fixtureId, fixtureTime } from '../shared/ids.ts';
import { projectRecord } from '../shared/project.ts';
import { workerBySlug } from '../shared/sessions.ts';

/** A personal archive row with a long title for narrow viewports. */
export const archivedPersonalSession = SessionSummarySchema.parse({
  ...workerBySlug('gift-wrap').summary,
  id: fixtureId(6, 79),
  name: 'dependency-cleanup',
  title: 'Review dependency cleanup and follow up on the remaining compatibility checks',
  projectId: null,
  archivedAt: fixtureTime(100),
});

/** A project in the archive with a long path for the repository label. */
export const archivedProject = ProjectSchema.parse({
  ...projectRecord(),
  repoUrl: 'https://github.com/example/a-long-repository-name-for-testing-archived-projects',
  archivedAt: FIXTURE_NOW,
  updatedAt: FIXTURE_NOW,
});
