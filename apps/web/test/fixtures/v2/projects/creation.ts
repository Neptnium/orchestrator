import {
  ProjectAccessSchema,
  ProjectRepositoryOptionListSchema,
  ProjectSchema,
} from '@app/protocol';
import { organizationAccount, team } from '../organizations/data.ts';
import { fixtureId } from '../shared/ids.ts';
import { projectRecord } from '../shared/project.ts';

/** URL pasted into the new project dialog. */
export const projectRepositoryUrl = 'https://git.example.com/platform/web-client.git';

/** Connected repository selected in new project tests. */
export const connectedRepository = 'platform/tools/web-client';

/** Sample connected host with both a nested repository and a second checkout. */
export const projectRepositoryOptions = ProjectRepositoryOptionListSchema.parse([
  {
    connectionId: fixtureId(70, 1),
    displayName: 'Platform Git',
    repositoryOrigin: 'https://git.example.com',
    repositories: [connectedRepository, 'platform/shared-api'],
  },
]);

/** Signed-in organization context for project creation. */
export const projectCreationMock = {
  organizationAccount: organizationAccount(),
  connectedProjectRepositories: true,
};

/** The Access tab's stored visibility and permissions. */
export const sampleProjectAccess = ProjectAccessSchema.parse({
  visibility: 'public',
  creatorId: projectCreationMock.organizationAccount.id,
  canManage: true,
  members: [],
});

/** The shared project with organization access available in settings. */
export const projectAccessMock = {
  ...projectCreationMock,
  sampleProject: ProjectSchema.parse({
    ...projectRecord(),
    organizationId: team.id,
    visibility: sampleProjectAccess.visibility,
  }),
  projectAccess: sampleProjectAccess,
};
