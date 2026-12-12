import { ProjectSchema, defaultProjectColor, projectInitial, type Project } from '@app/protocol';
import { fields } from '../responses.ts';
import { FIXTURE_NOW, fixtureId } from '../shared/ids.ts';
import { project, projectRecord } from '../shared/project.ts';

/** Id given to the project `POST /api/projects` creates. */
export const CREATED_PROJECT_ID = fixtureId(5, 100);

/**
 * What `POST /api/projects` answers: the new project, with the server's
 * defaults (`main`, `orch`, the colour and initial of its name).
 *
 * @param body - Request body (`name`, `repoUrl`, optional settings).
 * @returns The new project, parsed.
 */
export function createdProject(body: unknown): Project {
  const input = fields(body);
  const name = typeof input.name === 'string' ? input.name.trim() : 'New project';
  return ProjectSchema.parse({
    id: CREATED_PROJECT_ID,
    name,
    repoUrl: typeof input.repoUrl === 'string' ? input.repoUrl : project.repoUrl,
    defaultBranch: typeof input.defaultBranch === 'string' ? input.defaultBranch : 'main',
    branchPrefix: typeof input.branchPrefix === 'string' ? input.branchPrefix : 'orch',
    color: typeof input.color === 'string' ? input.color : defaultProjectColor(name),
    initial: typeof input.initial === 'string' ? input.initial : projectInitial(name),
    createdAt: FIXTURE_NOW,
    updatedAt: FIXTURE_NOW,
  });
}

/**
 * What `PATCH /api/projects/:id` answers for cctf-2: the project with the
 * request's changes (nothing is stored; the repository never changes).
 *
 * @param body - Request body.
 * @param current - The project before applying this change.
 * @returns The updated project.
 */
export function patchedProject(body: unknown, current: Project = projectRecord()): Project {
  const { repoUrl: _repoUrl, archived, ...changes } = fields(body);
  const next: Record<string, unknown> = { ...current, ...changes, updatedAt: FIXTURE_NOW };
  if (typeof archived === 'boolean') next.archivedAt = archived ? FIXTURE_NOW : null;
  return ProjectSchema.parse(next);
}
