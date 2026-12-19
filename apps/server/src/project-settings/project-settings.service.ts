import { projectMembership } from '../organizations/resource-membership.js';
import { Inject, Injectable } from '@nestjs/common';
import {
  AGENT_SETTINGS_ERROR_HTTP_STATUS,
  type AgentSettingProblem,
  type AgentSettingsApiError,
  checkAgentSettings,
  cleanupTimeLimitMs,
  hasRunnerScripts,
  type ProjectSettings,
  type ProjectSettingsPatch,
  ProjectSettingsSchema,
  projectRoleAgent,
  resolveSessionAgent,
  type RoleAgent,
  type RunnerCapability,
  type RunnerCommand,
  type RunnerScripts,
  RunnerScriptsSchema,
  type SessionAgentChoice,
  type SessionAutomation,
  type SessionRole,
  SESSION_ROLES,
  toRunnerScripts,
} from '@app/protocol';
import { sql } from 'kysely';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { apiError } from '../common/api-error.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import type { ProjectRow, SandboxRow } from '../db/schema.js';
import { effectiveEnvironment } from '../environment/environment-store.js';
import { DefaultBranchResolver } from '../projects/default-branch.js';
import { lookupRepositoryBranch, syncPrimaryBranch } from '../projects/project-repositories.js';
import { readDriverCatalog } from '../sessions/drivers.js';
import { SourceControlRegistry } from '../source-control/source-control-registry.js';
import {
  initialSessionAutomation,
  type SessionAgentFields,
  sessionAgentFields,
} from './session-agent.js';

/** What a new session starts with, from its project's settings and its own choices. */
export interface PreparedSession {
  /** The resolved agent (`resolveSessionAgent`). */
  agent: RoleAgent;
  /** Agent fields to write in `session.created` and send in `session.attach`. */
  fields: SessionAgentFields;
  /**
   * The project's enabled steps when the session is created
   * (`toRunnerScripts`), frozen in its `session.attach`; null when there
   * are none (no project, or no enabled step).
   */
  scripts: RunnerScripts | null;
  /** Automation toggles the session starts with (stored once sessions keep them). */
  automation: SessionAutomation;
  /** The custom image source, including the branch of a repository Dockerfile. */
  sandboxImage: SandboxRow['image_source'];
}

/**
 * Reads a project's settings as stored, with their defaults (a stored `{}`
 * is `DEFAULT_PROJECT_SETTINGS`).
 *
 * @param project - The project's row.
 * @returns The settings.
 */
export function projectSettingsOf(project: Pick<ProjectRow, 'settings'>): ProjectSettings {
  return ProjectSettingsSchema.parse(project.settings);
}

/**
 * How much longer than its usual deadline the server waits for a session's
 * `session.detached`: the time limits of the Cleanup steps it was attached
 * with (`cleanupTimeLimitMs`).
 *
 * @remarks
 * The steps are those frozen in the session's stored `session.attach`. A
 * runner that did not announce `scripts` received none and runs no cleanup,
 * so it gets no extra time.
 *
 * @param db - Connection or transaction.
 * @param sessionId - Session being stopped.
 * @returns Milliseconds to add; 0 without cleanup steps.
 */
export async function cleanupAllowanceMs(db: DbOrTx, sessionId: string): Promise<number> {
  const row = await db
    .selectFrom('runner_commands')
    .innerJoin('sandboxes', 'sandboxes.id', 'runner_commands.sandbox_id')
    .select(['runner_commands.command', 'sandboxes.runner_capabilities'])
    .where('runner_commands.session_id', '=', sessionId)
    .where('runner_commands.kind', '=', 'session.attach')
    .orderBy('runner_commands.position')
    .limit(1)
    .executeTakeFirst();
  if (row === undefined || !row.runner_capabilities.includes('scripts')) return 0;
  const scripts = RunnerScriptsSchema.safeParse((row.command as { scripts?: unknown }).scripts);
  return scripts.success ? cleanupTimeLimitMs(scripts.data.cleanup) : 0;
}

/**
 * Project settings on the server side: the catalog check of the agents a
 * change names, what a new session inherits from its project, the "auto"
 * default branch, and what a runner must support to attach a session.
 *
 * @remarks
 * Storage and the `PATCH` itself are in `ProjectsService`; this class holds
 * the rules every session creation path applies (`prepareSession`), so the
 * paths that create sessions later (the orchestrator's home and
 * `create_worker`, review runs, automations) apply the same ones.
 */
@Injectable()
export class ProjectSettingsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(DefaultBranchResolver) private readonly branches: DefaultBranchResolver,
    @Inject(SourceControlRegistry) private readonly sourceControl: SourceControlRegistry,
  ) {}

  /**
   * Checks each role a settings change names against the owner's driver catalog
   * (`checkAgentSettings`).
   *
   * @param ownerId - Owner of the project and reported model catalogs.
   * @param agents - The `agents` of a `ProjectSettingsPatch`.
   * @param db - The transaction applying the validated settings.
   * @throws HttpException 422 `AgentSettingsApiError` listing every problem.
   */
  async checkAgents(
    ownerId: string,
    agents: NonNullable<ProjectSettingsPatch['agents']>,
    db: DbOrTx,
  ): Promise<void> {
    const catalog = await readDriverCatalog(db, this.config, ownerId);
    const problems: AgentSettingProblem[] = SESSION_ROLES.flatMap((role) => {
      const agent = agents[role];
      return agent === undefined ? [] : checkAgentSettings(agent, catalog, role);
    });
    if (problems.length === 0) return;
    const list = problems
      .map((problem) => `${problem.role ?? 'agent'} ${problem.field} (${problem.code})`)
      .join(', ');
    const body: Omit<AgentSettingsApiError, 'statusCode' | 'error' | 'message'> = {
      code: 'invalid_agent',
      problems,
    };
    throw apiError(
      AGENT_SETTINGS_ERROR_HTTP_STATUS,
      `The driver catalog refuses these agent settings: ${list}`,
      body,
    );
  }

  /**
   * Works out what a new session starts with.
   *
   * @remarks
   * The agent is `resolveSessionAgent` of the choice and the role's agent
   * (`projectRoleAgent`): a session without project inherits `FALLBACK_ROLE_AGENT`,
   * which gives what it got before project settings existed. The scripts
   * are the project's enabled steps now: a later change of the project
   * does not reach the session.
   *
   * @param project - The session's project (read in the creation
   *   transaction), or null.
   * @param role - The session's role.
   * @param choice - What the creation chose (`chosenAgentFields` for a REST body).
   * @returns The agent, its fields, scripts, automation toggles and custom image source.
   */
  prepareSession(
    project: Pick<ProjectRow, 'settings' | 'default_branch'> | null,
    role: SessionRole,
    choice: SessionAgentChoice,
  ): PreparedSession {
    const settings = project === null ? null : projectSettingsOf(project);
    const agent = resolveSessionAgent(choice, projectRoleAgent(settings, role));
    const scripts = settings === null ? null : toRunnerScripts(settings.scripts);
    const image = settings?.sandboxImage ?? null;
    return {
      agent,
      fields: {
        ...sessionAgentFields(agent, choice, project !== null),
        ...(role === 'worker' && settings !== null && settings.merges.agentMerges !== 'off'
          ? { agentMerges: settings.merges.agentMerges }
          : {}),
      },
      scripts: scripts !== null && hasRunnerScripts(scripts) ? scripts : null,
      automation: initialSessionAutomation(settings, role),
      sandboxImage:
        image?.kind === 'dockerfile' && project !== null
          ? { ...image, branch: project.default_branch }
          : image?.kind === 'image'
            ? image
            : null,
    };
  }

  /**
   * Moves the default branch of a project that follows its remote
   * (`defaultBranchAuto`) to the remote's `HEAD`, before a worker branch is
   * created from it.
   *
   * @remarks
   * Looks up the repository on its serving connection or by public HTTPS,
   * outside any transaction. When the remote cannot be read, the project
   * keeps its branch. Publishes `project.changed` when the branch moved.
   *
   * @param ownerId - The project's owner; another user's project is ignored.
   * @param projectId - Project id.
   */
  async refreshDefaultBranch(ownerId: string, projectId: string): Promise<void> {
    const project = await this.db
      .selectFrom('projects')
      .leftJoin('project_repositories as primary', (join) =>
        join.onRef('primary.project_id', '=', 'projects.id').on('primary.is_primary', '=', true),
      )
      .select([
        'projects.repo_url',
        'projects.default_branch',
        'projects.default_branch_auto',
        'projects.organization_id',
        'primary.connection_id',
        'primary.id as primary_id',
      ])
      .where('projects.id', '=', projectId)
      .where(projectMembership(ownerId))
      .executeTakeFirst();
    if (project?.default_branch_auto !== true) return;
    const head = await lookupRepositoryBranch(
      this.sourceControl,
      this.branches,
      project.organization_id,
      project.repo_url,
      project.connection_id,
    );
    if (head === null || head === project.default_branch) return;
    const updated = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .updateTable('projects')
        .set({ default_branch: head, updated_at: sql<Date>`now()` })
        .where('id', '=', projectId)
        .where('repo_url', '=', project.repo_url)
        .where('default_branch_auto', '=', true)
        .where('default_branch', '!=', head)
        .where(
          sql<boolean>`(select id from project_repositories where project_id = projects.id and is_primary)
          is not distinct from ${project.primary_id}::uuid`,
        )
        .returning(['id', 'default_branch', 'default_branch_auto'])
        .executeTakeFirst();
      if (row !== undefined) await syncPrimaryBranch(tx, row);
      return row;
    });
    if (updated !== undefined) this.bus.publish('project.changed', { projectId });
  }

  /**
   * Adapts a `session.attach` to the runner about to receive it, or says
   * why that runner must not attach the session.
   *
   * @remarks
   * A runner without `scripts` gets no `scripts`; when the session has
   * Setup steps it must not start the agent without them, so it is refused.
   * A runner without `project.mcp` is refused a project with MCP servers.
   * A runner without `environment` is refused a session whose project has a
   * set variable (read now: the variables are fetched at session start).
   * docs/protocol.md, "Capabilities".
   *
   * @param command - The stored attach command; `scripts` is removed from it
   *   when the runner cannot run them.
   * @param supports - Whether the runner announced a capability.
   * @returns Why the session cannot be attached to this runner, or null.
   */
  async attachRefusal(
    command: Extract<RunnerCommand, { kind: 'session.attach' }>,
    supports: (capability: RunnerCapability) => boolean,
  ): Promise<string | null> {
    if (command.scripts !== undefined && !supports('scripts')) {
      if (command.scripts.setup.length > 0) {
        return "The project has Setup steps, and the sandbox's runner cannot run them (it does not announce scripts): use a newer sandbox image";
      }
      delete command.scripts;
    }
    if (!supports('environment')) {
      const session = await this.db
        .selectFrom('sessions')
        .select('project_id')
        .where('id', '=', command.sessionId)
        .executeTakeFirst();
      if (
        session?.project_id != null &&
        (await effectiveEnvironment(this.db, session.project_id)).length > 0
      ) {
        return "The project has environment variables, and the sandbox's runner cannot receive them (it does not announce environment): use a newer sandbox image";
      }
    }
    if (!supports('project.mcp')) {
      const project = await this.db
        .selectFrom('sessions')
        .innerJoin('projects', 'projects.id', 'sessions.project_id')
        .select('projects.settings')
        .where('sessions.id', '=', command.sessionId)
        .executeTakeFirst();
      if (project !== undefined && projectSettingsOf(project).mcpServers.length > 0) {
        return "The project has MCP servers, and the sandbox's runner cannot configure them: use a newer sandbox image";
      }
    }
    return null;
  }
}
