import {
  NO_PROJECT,
  ProjectSnapshotSchema,
  type Project,
  type ProjectScope,
  type ProjectSnapshot,
  type SessionSummary,
} from '@app/protocol';
import { project, projectRecord } from '../shared/project.ts';
import { archivedWorkers, workers } from '../shared/sessions.ts';

/*
 * What `GET /api/projects/:scope/stream` sends first: the `snapshot` frame of
 * the cctf-2 project and of the project-less sessions (`none`), built from
 * the same sessions as the REST answers.
 */

/**
 * Tells whether a session belongs to a scope.
 *
 * @param summary - The session.
 * @param scope - Project id, or `none`.
 * @returns True when its project is the scope.
 */
function inScope(summary: SessionSummary, scope: ProjectScope): boolean {
  return (summary.projectId ?? NO_PROJECT) === scope;
}

/**
 * The `snapshot` frame of a scope: its active sessions (newest first, as
 * the server sends them) and its archived count.
 *
 * @param scope - The cctf-2 project id, or `none`.
 * @param sample - The scenario's project.
 * @returns The snapshot (parsed), or undefined for an unknown scope.
 */
export function projectSnapshot(
  scope: ProjectScope,
  sample: Project = projectRecord(),
): ProjectSnapshot | undefined {
  if (scope !== project.id && scope !== NO_PROJECT) return undefined;
  const sessions = workers
    .map((fixture) => fixture.summary)
    .filter((summary) => inScope(summary, scope))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const archivedSessionCount = archivedWorkers.filter((fixture) =>
    inScope(fixture.summary, scope),
  ).length;
  return ProjectSnapshotSchema.parse({
    project: scope === NO_PROJECT ? null : sample,
    sessions,
    archivedSessionCount,
  });
}

/**
 * Snapshots of the cctf-2 and project-less streams.
 *
 * @param sample - The scenario's project.
 * @returns The snapshots.
 */
export function sampleProjectStreams(sample?: Project): Record<string, ProjectSnapshot> {
  const streams: Record<string, ProjectSnapshot> = {};
  for (const scope of [project.id, NO_PROJECT]) {
    const snapshot = projectSnapshot(scope, sample);
    if (snapshot !== undefined) streams[scope] = snapshot;
  }
  return streams;
}
