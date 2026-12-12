import {
  WorkspaceFileSchema,
  WorkspaceGitSummarySchema,
  WorkspaceListingSchema,
} from '@app/protocol';
import type { FixtureContribution } from '../../../contracts.ts';
import { sessionDetail, workerBySlug } from '../../../shared/sessions.ts';
import { sessionEndpoint } from '../../route.ts';
import {
  MODIFIED_FILE,
  workspaceFile,
  workspaceGitSummary,
  workspaceListing,
  workspaceResponse,
} from './workspace.ts';

const session = sessionDetail(workerBySlug('sleigh-bus'));

export default {
  samples: [
    {
      name: 'workspace tree',
      schema: WorkspaceListingSchema,
      value: workspaceListing(session, ''),
    },
    {
      name: 'workspace file',
      schema: WorkspaceFileSchema,
      value: workspaceFile(session, MODIFIED_FILE),
    },
    {
      name: 'workspace git summary',
      schema: WorkspaceGitSummarySchema,
      value: workspaceGitSummary(session),
    },
  ],
  routes: [
    sessionEndpoint('GET', /\/workspace\/(tree|file|git)/, ({ status }, { searchParams }, match) =>
      workspaceResponse(status, match[2]!, searchParams),
    ),
  ],
} satisfies FixtureContribution;
