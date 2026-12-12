import { ProjectSchema } from '@app/protocol';
import type { FixtureContribution } from '../contracts.ts';
import { json } from '../responses.ts';
import { project, projectRecord } from '../shared/project.ts';
import { createdProject, patchedProject } from './mutations.ts';
import { sampleProjectStreams } from './project-streams.ts';

const projectPath = `/api/projects/${project.id}`;

export default {
  samples: [{ name: 'cctf-2 project', schema: ProjectSchema, value: projectRecord() }],
  projectStreams: sampleProjectStreams,
  routes: [
    { method: 'GET', path: '/api/projects', respond: () => json(200, [projectRecord()]) },
    {
      method: 'POST',
      path: '/api/projects',
      respond: ({ body }) => json(201, createdProject(body)),
    },
    { method: 'GET', path: projectPath, respond: () => json(200, projectRecord()) },
    { method: 'PATCH', path: projectPath, respond: ({ body }) => json(200, patchedProject(body)) },
  ],
} satisfies FixtureContribution;
