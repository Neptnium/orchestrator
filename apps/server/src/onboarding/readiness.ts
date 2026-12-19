import {
  agentAllowlistViolation,
  grantableRepositoryAccess,
  isAllowed,
  modelProvider,
  RepoUrlSchema,
  usesModelProvider,
  type Me,
  type OnboardingReadiness,
  type OnboardingStep,
} from '@app/protocol';
import { sql } from 'kysely';
import { usableAgentAccounts } from '../agent-accounts/agent-account-access.js';
import { accountStatus } from '../agent-accounts/agent-accounts.service.js';
import type { AppConfig } from '../config/config.js';
import type { Db } from '../db/database.js';
import { organizationActor, selectedOrganization } from '../organizations/organization-access.js';
import type { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { grantsByOrganization } from '../organizations/repository-grant-store.js';
import { projectMembership } from '../organizations/resource-membership.js';
import type { DefaultBranchResolver } from '../projects/default-branch.js';
import { readDriverCatalog } from '../sessions/drivers.js';
import {
  rankRecords,
  type SourceControlRegistry,
} from '../source-control/source-control-registry.js';

const done: OnboardingStep = { status: 'done' };
const waiting: OnboardingStep = {
  status: 'blocked',
  reason: 'Finish the previous steps first.',
};

// Probe only after local evidence is exhausted. Bound concurrent remote requests.
const PUBLIC_LOOKUP_CONCURRENCY = 4;

async function hasPublicRepository(branches: DefaultBranchResolver, repoUrls: string[]) {
  const urls = [...new Set(repoUrls)].filter((url) => RepoUrlSchema.safeParse(url).success);
  for (let offset = 0; offset < urls.length; offset += PUBLIC_LOOKUP_CONCURRENCY) {
    const results = await Promise.all(
      urls.slice(offset, offset + PUBLIC_LOOKUP_CONCURRENCY).map((url) => branches.lookup(url)),
    );
    if (results.some((branch) => branch !== null)) return true;
  }
  return false;
}

async function projectReadiness(
  db: Db,
  registry: SourceControlRegistry,
  branches: DefaultBranchResolver,
  userId: string,
  organizationId: string,
) {
  const projects = await db
    .selectFrom('projects')
    .leftJoin('project_repositories as checkout', 'checkout.project_id', 'projects.id')
    .select([
      'projects.id as project_id',
      sql<string>`coalesce(checkout.repo_url, projects.repo_url)`.as('repo_url'),
      'checkout.connection_id',
      sql<string>`count(checkout.id) over (partition by projects.id)`.as('checkout_count'),
    ])
    .where('projects.organization_id', '=', organizationId)
    .where('projects.archived_at', 'is', null)
    .where(projectMembership(userId))
    .execute();
  if (projects.length === 0) return { project: false, repository: false };

  const [records, grants] = await Promise.all([
    registry.connections(),
    grantsByOrganization(db, [organizationId]),
  ]);
  const rules = grants.get(organizationId) ?? [];
  const granted = projects.some(({ repo_url, connection_id, checkout_count }) => {
    if (connection_id === null && Number(checkout_count) > 1) return false;
    return rankRecords(repo_url, records, rules).some(
      ({ record, coverage }) =>
        (connection_id === null || connection_id === record.id) &&
        coverage !== 'none' &&
        record.status === 'connected' &&
        grantableRepositoryAccess('read', record) !== null,
    );
  });
  if (granted) return { project: true, repository: true };

  const cloned = await startedSessions(db, userId, organizationId)
    .where('sessions.project_id', 'in', [...new Set(projects.map(({ project_id }) => project_id))])
    .where((eb) =>
      eb.or([
        eb('projects.repo_url', '=', eb.ref('sessions.repo_url')),
        eb.exists(
          eb
            .selectFrom('project_repositories as current')
            .select('current.id')
            .whereRef('current.project_id', '=', 'sessions.project_id')
            .whereRef('current.repo_url', '=', 'sessions.repo_url'),
        ),
      ]),
    )
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('session_events as workspace')
          .select('workspace.seq')
          .whereRef('workspace.session_id', '=', 'sessions.id')
          .where('workspace.type', '=', 'workspace.ready')
          .where(sql<boolean>`workspace.payload->>'repoUrl' = sessions.repo_url`),
      ),
    )
    .limit(1)
    .executeTakeFirst();
  const repository =
    cloned !== undefined ||
    (await hasPublicRepository(
      branches,
      projects.map(({ repo_url }) => repo_url),
    ));
  return { project: true, repository };
}

async function agentReadiness(
  db: Db,
  config: AppConfig,
  policies: OrganizationPoliciesService,
  userId: string,
  organizationId: string,
) {
  const scope = { userId, organizationId };
  const accounts = (await usableAgentAccounts(db, scope)).filter(
    (row) => accountStatus(row, config.environmentKeys) === 'ready',
  );
  if (accounts.length === 0) return 'missing';

  // The final action opens a standalone chat, which uses instance model routing
  // and policy, while allowing accounts shared in the user's organization.
  const [drivers, layers] = await Promise.all([
    readDriverCatalog(db, config, userId, scope, undefined, null),
    policies.layers(db, null),
  ]);
  const available = drivers.some(({ id, available, models }) => {
    if (!available) return false;
    const matching = accounts.filter(({ agent }) => agent === id);
    if (matching.length === 0) return false;

    const allowed = (model: string | null) =>
      agentAllowlistViolation(layers, id, model) === undefined;
    if (usesModelProvider(id)) {
      return models.some(
        ({ id: model }) =>
          allowed(model) && matching.some(({ provider }) => provider === modelProvider(model)),
      );
    }
    const modelPolicy = layers.find(({ policy }) => policy.allowedModels !== undefined);
    const modelIds = modelPolicy?.policy.allowedModels?.[id] ?? [];
    return allowed(null) || modelIds.some(allowed);
  });
  return available ? 'ready' : 'unavailable';
}

function startedSessions(db: Db, userId: string, organizationId: string) {
  const stillOwned = db
    .selectFrom('sessions as owned')
    .select('owned.id')
    .where('owned.owner_id', '=', userId)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('session_events as transfer')
            .select('transfer.seq')
            .whereRef('transfer.session_id', '=', 'owned.id')
            .where(sql<boolean>`transfer.type = 'session.transferred'`),
        ),
      ),
    );

  // The first transfer names the starter even after subsequent transfers.
  const transferred = db
    .selectFrom('session_events as outgoing')
    .select('outgoing.session_id as id')
    .where(sql<boolean>`outgoing.type = 'session.transferred'`)
    .where(sql<boolean>`outgoing.payload->>'fromUserId' = ${userId}`)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('session_events as prior')
            .select('prior.seq')
            .whereRef('prior.session_id', '=', 'outgoing.session_id')
            .whereRef('prior.seq', '<', 'outgoing.seq')
            .where(sql<boolean>`prior.type = 'session.transferred'`),
        ),
      ),
    );

  return db
    .selectFrom(stillOwned.unionAll(transferred).as('starter'))
    .innerJoin('sessions', 'sessions.id', 'starter.id')
    .leftJoin('projects', 'projects.id', 'sessions.project_id')
    .select('sessions.id')
    .where((eb) =>
      eb.or([
        eb('projects.organization_id', '=', organizationId),
        eb.and([
          eb('sessions.project_id', 'is', null),
          eb.or([
            eb('sessions.agent_account_organization_id', '=', organizationId),
            eb('sessions.agent_account_organization_id', 'is', null),
          ]),
        ]),
      ]),
    );
}

async function taskReadiness(db: Db, userId: string, organizationId: string) {
  const started = startedSessions(db, userId, organizationId);
  const completed = await started
    .where('sessions.project_id', 'is not', null)
    .where('sessions.role', '=', 'worker')
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('session_events as turn')
          .select('turn.seq')
          .whereRef('turn.session_id', '=', 'sessions.id')
          .where('turn.type', '=', 'turn.completed')
          .where(sql<boolean>`turn.payload->>'stopReason' = 'end_turn'`),
      ),
    )
    .limit(1)
    .executeTakeFirst();
  if (completed !== undefined) return 'completed_project';

  const standalone = await started
    .where('sessions.project_id', 'is', null)
    .innerJoin('session_events as creation', (join) =>
      join
        .onRef('creation.session_id', '=', 'sessions.id')
        .on('creation.seq', '=', 1)
        .on('creation.type', '=', 'session.created'),
    )
    .limit(1)
    .executeTakeFirst();
  return standalone !== undefined ? 'started_chat' : 'pending';
}

/**
 * Derives first-task readiness from the same access, grant and account data used by sessions.
 * @remarks Legacy project-less sessions with no stored organization scope count for their original starter.
 *
 * @param db - Connection to Postgres.
 * @param config - Server settings for driver availability.
 * @param registry - Source control connections, including environment-managed connections.
 * @param branches - Anonymous Git lookup for repositories with no other readiness evidence.
 * @param policies - Policy resolver for the new-chat action.
 * @param user - Signed-in user and current organization.
 * @returns The dismissal flag and, while onboarding is active, the four readiness steps.
 */
export async function readOnboarding(
  db: Db,
  config: AppConfig,
  registry: SourceControlRegistry,
  branches: DefaultBranchResolver,
  policies: OrganizationPoliciesService,
  user: Me,
): Promise<OnboardingReadiness> {
  const organizationId = selectedOrganization(user);
  const askForProject: OnboardingStep = {
    status: 'blocked',
    reason: 'Ask an organization owner or admin to give you access to a project.',
  };
  if (organizationId === null) {
    return {
      dismissed: false,
      steps: { project: askForProject, repository: waiting, agent: waiting, task: waiting },
    };
  }

  const dismissal = await db
    .selectFrom('user_onboarding')
    .select('dismissed_at')
    .where('user_id', '=', user.id)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  if (dismissal !== undefined) return { dismissed: true };

  const [actor, readiness, connectedAgent, taskProgress] = await Promise.all([
    organizationActor(db, organizationId, user),
    projectReadiness(db, registry, branches, user.id, organizationId),
    agentReadiness(db, config, policies, user.id, organizationId),
    taskReadiness(db, user.id, organizationId),
  ]);
  const project = readiness.project
    ? done
    : isAllowed(actor, 'project.create')
      ? ({ status: 'next', action: 'create_project' } as const)
      : askForProject;

  let repository: OnboardingStep = waiting;
  if (readiness.project) {
    repository = readiness.repository
      ? done
      : isAllowed(actor, 'source_control.manage')
        ? {
            status: 'blocked',
            reason: 'Connect a Git host and grant access to a project repository.',
            action: 'source_control',
          }
        : {
            status: 'blocked',
            reason: 'Ask an instance admin to connect the Git host and grant repository access.',
          };
  }

  // A successful project turn also proves the user could run an agent
  // with an instance credential or other configuration.
  const agent = taskProgress === 'completed_project' ? 'ready' : connectedAgent;
  let agentStep: OnboardingStep = agent === 'ready' ? done : waiting;
  if (agent !== 'ready' && readiness.repository) {
    if (agent === 'unavailable') {
      agentStep = {
        status: 'blocked',
        reason: 'Ask an instance admin to check which agents and models you can run.',
      };
    } else if (isAllowed(actor, 'agent_accounts.manage_personal')) {
      agentStep = {
        status: 'blocked',
        reason: 'Connect an agent account so you can run a task.',
        action: 'agent_accounts',
      };
    } else {
      agentStep = {
        status: 'blocked',
        reason: 'Ask an organization owner or admin to share an agent account with you.',
      };
    }
  }

  let task: OnboardingStep = taskProgress === 'pending' ? waiting : done;
  if (taskProgress === 'pending' && readiness.repository && agent === 'ready') {
    task = isAllowed(actor, 'session.create')
      ? { status: 'next', action: 'start_task' }
      : {
          status: 'blocked',
          reason: 'Ask an organization owner or admin for member access to start a task.',
        };
  }
  return {
    dismissed: false,
    steps: { project, repository, agent: agentStep, task },
  };
}
