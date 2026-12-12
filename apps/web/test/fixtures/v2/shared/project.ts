import { ProjectSchema, type Project } from '@app/protocol';
import { fixtureId, fixtureTime } from './ids.ts';

/** The sample project as the API returns it, plus its workspace path (not in the protocol). */
export interface V2ProjectFixture extends Project {
  /** Workspace path shown in the UI; SPEC.md: never a real home folder. */
  path: string;
}

/** The sample project of SPEC.md: the user's CTF project `cctf-2` (schema defaults applied). */
export const project: V2ProjectFixture = {
  ...ProjectSchema.parse({
    id: fixtureId(5, 1),
    name: 'cctf-2',
    repoUrl: 'https://git.example.com/you/cctf-2.git',
    defaultBranch: 'main',
    branchPrefix: 'ao',
    color: '#7b61ff',
    initial: 'c',
    createdAt: fixtureTime(-24 * 60),
    updatedAt: fixtureTime(0),
  }),
  path: '~/code/cctf-2',
};

/**
 * The project without the fixture-only fields, as `GET /api/projects` returns it.
 *
 * @returns The protocol `Project`.
 */
export function projectRecord(): Project {
  const { path: _path, ...record } = project;
  return record;
}
