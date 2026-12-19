import {
  PROJECT_REPOSITORY_OPTIONS_PATH,
  ProjectAccessSchema,
  ProjectRepositoryOptionListSchema,
  ProjectSchema,
  type Project,
  type ProjectAccess,
} from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { json } from '../responses.ts';
import { project, projectRecord } from '../shared/project.ts';
import { projectRepositoryOptions, sampleProjectAccess } from './creation.ts';
import { createdProject, patchedProject } from './mutations.ts';
import { sampleProjectStreams } from './project-streams.ts';

const projectPath = `/api/projects/${project.id}`;

declare module '../contracts.ts' {
  interface MockApiOptions {
    /** Overrides the shared cctf-2 project in REST responses and its stream snapshot. */
    sampleProject?: Project;
    /** Offers the fixture Git host on the project repository picker. */
    connectedProjectRepositories?: boolean;
    /** Overrides the shared project's Access response for a specific scenario. */
    projectAccess?: ProjectAccess;
  }
}

export default {
  samples: [
    { name: 'cctf-2 project', schema: ProjectSchema, value: projectRecord() },
    {
      name: 'project repository options',
      schema: ProjectRepositoryOptionListSchema,
      value: projectRepositoryOptions,
    },
    { name: 'project access', schema: ProjectAccessSchema, value: sampleProjectAccess },
  ],
  projectStreams: (options) => sampleProjectStreams(options?.sampleProject),
  routes: [
    {
      method: 'GET',
      path: PROJECT_REPOSITORY_OPTIONS_PATH,
      respond: (_request, { connectedProjectRepositories }) =>
        json(200, connectedProjectRepositories ? projectRepositoryOptions : []),
    },
    {
      method: 'GET',
      path: '/api/projects',
      respond: ({ searchParams }, { sampleProject }) => {
        const id = searchParams.get('organizationId');
        const project = sampleProject ?? projectRecord();
        return json(200, id === null || id === project.organizationId ? [project] : []);
      },
    },
    {
      method: 'POST',
      path: '/api/projects',
      respond: ({ body }) => json(201, createdProject(body)),
    },
    {
      method: 'GET',
      path: projectPath,
      respond: (_request, { sampleProject }) => json(200, sampleProject ?? projectRecord()),
    },
    {
      method: 'PATCH',
      path: projectPath,
      respond: ({ body }, { sampleProject }) => json(200, patchedProject(body, sampleProject)),
    },
  ],
} satisfies FixtureContribution;
