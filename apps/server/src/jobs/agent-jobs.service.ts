import { Inject, Injectable } from '@nestjs/common';
import {
  AGENT_JOBS_GROUP_LIMIT,
  AgentDriverIdSchema,
  formatSandboxCompute,
  isAllowed,
  SessionAgentChoiceSchema,
  type AgentJob,
  type AgentJobGroup,
  type AgentJobs,
  type AgentJobsSummary,
  type Me,
  type OrganizationRole,
  type SessionRole,
} from '@app/protocol';
import { sql } from 'kysely';
import { AutomationSchedules } from '../automations/automation-schedules.service.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import {
  projectMembership,
  sessionMembership,
  sessionWriteAccess,
} from '../organizations/resource-membership.js';

/** Statuses of a session whose turn runs or waits for a permission answer. */
const LIVE = sql`('running', 'waiting_permission')`;
/** Events after which a runner's queue is empty. */
const QUEUE_RESETS = sql`(
  'session.recovering', 'session.detached', 'session.stopped', 'session.crashed', 'session.failed'
)`;
/** Events that close every permission request before them (`openSessionPermissions`). */
const PERMISSION_BOUNDARIES = sql`(
  'session.created', 'session.ready', 'turn.started', 'turn.completed', 'session.recovering',
  'session.detached', 'session.stopped', 'session.crashed', 'session.failed'
)`;
/** How a merge request's method reads in its detail line. */
const MERGE_LABELS: Record<string, string> = {
  squash: 'squash and merge',
  merge: 'merge',
  rebase: 'rebase and merge',
};
/** Recent prompts per session scanned for the queue (the queue has no hard cap). */
const QUEUE_SCAN = 50;
const SCHEDULE_WINDOW_MS = 60 * 60_000;
const NO_ACTIONS = { stopTurn: false, cancelPrompt: false, pauseAutomation: false };

/** Session, project and person columns shared by the session-based job queries. */
export interface SessionColumns {
  session_id: string;
  session_title: string | null;
  session_name: string;
  session_role: SessionRole;
  driver: string;
  project_id: string | null;
  project_name: string | null;
  person_id: string | null;
  person_name: string | null;
  person_email: string | null;
  can_prompt: boolean;
}

function driverOf(value: unknown) {
  const parsed = AgentDriverIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function oneLine(text: string | null, max = 200): string | null {
  if (text === null) return null;
  const line = text.replace(/\s+/g, ' ').trim();
  if (line === '') return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function sessionFields(row: SessionColumns) {
  return {
    sessionId: row.session_id,
    sessionRole: row.session_role,
    projectId: row.project_id,
    projectName: row.project_name,
    driver: driverOf(row.driver),
    personId: row.person_id,
    personName: row.person_name ?? row.person_email,
  };
}

function sessionTitle(row: SessionColumns): string {
  return oneLine(row.session_title) ?? row.session_name;
}

/** Session columns shared by the session-based groups; `person` is the session owner. */
const SESSION_COLUMNS = sql`
  sessions.id as session_id, sessions.title as session_title, sessions.name as session_name,
  sessions.role as session_role, sessions.driver, sessions.project_id,
  projects.name as project_name`;

/**
 * Running and waiting sessions with their turn, current tool, permission
 * prompt and turn author. Reads the partial index `sessions_jobs_live_idx`;
 * each lateral walks one session's events backwards through its primary key.
 * Each group has its own row limit. Exported for the query plan check.
 * @param userId - Caller, for the session read and write predicates.
 * @param organizationId - Organization of the page.
 * @param group - Running turns, or sessions waiting for a human.
 * @param limit - Most rows read: the group cap plus one, to detect truncation.
 * @returns The query.
 */
export function liveSessionsQuery(
  userId: string,
  organizationId: string,
  group: 'running' | 'waiting',
  limit = AGENT_JOBS_GROUP_LIMIT + 1,
) {
  const inGroup =
    group === 'running'
      ? sql`sessions.status = 'running' and sessions.activity <> 'needs_input'`
      : sql`(sessions.status = 'waiting_permission' or sessions.activity = 'needs_input')`;
  return sql<
    SessionColumns & {
      status: string;
      activity: string;
      last_activity_at: Date;
      turn_ts: Date | null;
      tool_title: string | null;
      permission_ts: Date | null;
      permission_title: string | null;
    }
  >`
      select ${SESSION_COLUMNS}, sessions.status, sessions.activity, sessions.last_activity_at,
        turn.ts as turn_ts, tool.title as tool_title,
        permission.ts as permission_ts, permission.title as permission_title,
        case when author.id is null then owner.id else author.id end as person_id,
        case when author.id is null then owner.display_name else author.display_name end
          as person_name,
        case when author.id is null then owner.email else author.email end as person_email,
        ${sessionWriteAccess(userId)} as can_prompt
      from sessions
      left join projects on projects.id = sessions.project_id
      join users as owner on owner.id = sessions.owner_id
      left join lateral (
        select event.seq, event.created_at as ts, event.payload from session_events as event
        where event.session_id = sessions.id and event.type = 'turn.started'
        order by event.seq desc limit 1
      ) as turn on true
      left join lateral (
        select coalesce(nullif(event.payload->>'description', ''), event.payload->>'title') as title
        from session_events as event
        where event.session_id = sessions.id and event.type = 'tool.call'
          and event.seq > coalesce(turn.seq, 0)
        order by event.seq desc limit 1
      ) as tool on true
      left join lateral (
        select event.seq from session_events as event
        where sessions.status = 'waiting_permission' and event.session_id = sessions.id
          and event.type in ${PERMISSION_BOUNDARIES}
        order by event.seq desc limit 1
      ) as boundary on true
      -- The newest request still open since the last boundary, as in
      -- openSessionPermissions: no later resolution of the same request.
      left join lateral (
        select event.created_at as ts, event.payload->>'title' as title
        from session_events as event
        left join lateral (
          select true as hit from session_events as answer
          where answer.session_id = event.session_id and answer.seq > event.seq
            and answer.type = 'permission.resolved'
            and answer.payload->>'turnId' = event.payload->>'turnId'
            and answer.payload->>'requestId' = event.payload->>'requestId'
          limit 1
        ) as answer on true
        where sessions.status = 'waiting_permission' and event.session_id = sessions.id
          and event.seq > coalesce(boundary.seq, 0) and event.type = 'permission.requested'
          and answer.hit is null
        order by event.seq desc limit 1
      ) as permission on true
      left join lateral (
        select event.payload->>'authorId' as author_id from session_events as event
        where event.session_id = sessions.id and event.type = 'user.message'
          and event.seq < turn.seq and event.payload->>'commandId' = turn.payload->>'commandId'
        order by event.seq desc limit 1
      ) as prompt on true
      left join users as author on author.id::text = prompt.author_id
      where (sessions.status in ${LIVE} or sessions.activity = 'needs_input') and ${inGroup}
        and ${sessionMembership(userId, organizationId)}
      order by sessions.last_activity_at desc
      limit ${limit}
  `;
}

/**
 * Queued prompts of the given live sessions. Each session is read through the
 * `(session_id, seq)` primary key, from the previous turn's start: a prompt
 * queued before the previous turn started and still waiting is not listed.
 * The caller passes sessions that already passed the read predicate.
 * Exported for the query plan check.
 * @param userId - Caller, for the prompt-write predicate.
 * @param sessionIds - Running or waiting sessions the caller can read.
 * @returns The query.
 */
export function queuedPromptsQuery(userId: string, sessionIds: readonly string[]) {
  return sql<
    SessionColumns & { ts: Date; command_id: string; text: string; edited: string | null }
  >`
    select ${SESSION_COLUMNS}, queued.ts, queued.command_id, queued.text, edit.text as edited,
      case when author.id is null then owner.id else author.id end as person_id,
      case when author.id is null then owner.display_name else author.display_name end
        as person_name,
      case when author.id is null then owner.email else author.email end as person_email,
      ${sessionWriteAccess(userId)} as can_prompt
    from sessions
    left join projects on projects.id = sessions.project_id
    join users as owner on owner.id = sessions.owner_id
    join lateral (
      select coalesce((
        select event.seq from session_events as event
        where event.session_id = sessions.id and event.type = 'turn.started'
        order by event.seq desc offset 1 limit 1
      ), 0) as seq
    ) as bound on true
    join lateral (
      select event.seq, event.created_at as ts, event.payload->>'commandId' as command_id,
        event.payload->>'text' as text, event.payload->>'authorId' as author_id
      from session_events as event
      where event.session_id = sessions.id and event.seq > bound.seq
        and event.type = 'user.message'
      order by event.seq desc limit ${QUEUE_SCAN}
    ) as queued on true
    left join lateral (
      select event.payload->>'text' as text from session_events as event
      where event.session_id = sessions.id and event.seq > queued.seq
        and event.type = 'prompt.edited' and event.payload->>'promptCommandId' = queued.command_id
      order by event.seq desc limit 1
    ) as edit on true
    left join users as author on author.id::text = queued.author_id
    -- A lateral with a limit, not NOT EXISTS: the planner would turn NOT EXISTS
    -- into an anti-join over the whole events table (measured on 1M events).
    left join lateral (
      select true as hit from session_events as done
      where done.session_id = sessions.id and done.seq > queued.seq
        and (
          done.type in ${QUEUE_RESETS}
          or (
            done.type in ('turn.started', 'prompt.cancelled')
            and done.payload->>'commandId' = queued.command_id
          )
        )
      limit 1
    ) as done on true
    where sessions.id = any(${[...sessionIds]}::uuid[]) and done.hit is null
    order by queued.ts desc
    limit ${AGENT_JOBS_GROUP_LIMIT + 1}
  `;
}

/**
 * Reads what the agents of an organization are doing now, within what the
 * caller can read: one query per group over partial indexes, newest first.
 */
@Injectable()
export class AgentJobsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AutomationSchedules) private readonly schedules: AutomationSchedules,
  ) {}

  /**
   * Lists the caller's readable jobs in an organization.
   * @param user - Signed-in member (the route checked `organization.jobs.read`).
   * @param organizationId - Organization of the page.
   * @returns Every group, each cut at {@link AGENT_JOBS_GROUP_LIMIT} rows.
   */
  async list(user: Me, organizationId: string): Promise<AgentJobs> {
    const { live, queued, resources, merges, automations, runs, reviews } = await this.db
      .transaction()
      // One snapshot for every group: the queue is read by session id, so it
      // must see the same access and events as the session read before it.
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (tx) => {
        // The laterals' cost estimates trigger JIT compilation, measured at
        // about 1 s on 1M events against 36 ms of execution: not worth it here.
        await sql`set local jit = off`.execute(tx);
        const current = await this.liveSessions(tx, user, organizationId);
        return {
          live: current.jobs,
          // The queue is read only for the live sessions the first query selected.
          queued: await this.queuedPrompts(tx, user, current.queueSessions),
          resources: await this.resourceRequests(tx, user, organizationId),
          merges: await this.mergeRequests(tx, user, organizationId),
          automations: await this.scheduledAutomations(tx, user, organizationId),
          runs: await this.automationRuns(tx, user, organizationId),
          reviews: await this.reviews(tx, user, organizationId),
        };
      });
    const all = [...live, ...resources, ...merges, ...queued, ...runs, ...automations, ...reviews];
    const truncated = new Set<AgentJobGroup>();
    const kept: AgentJob[] = [];
    const perGroup = new Map<AgentJobGroup, number>();
    for (const job of all.sort((a, b) => Date.parse(b.since) - Date.parse(a.since))) {
      const count = perGroup.get(job.group) ?? 0;
      if (count >= AGENT_JOBS_GROUP_LIMIT) {
        truncated.add(job.group);
        continue;
      }
      perGroup.set(job.group, count + 1);
      kept.push(job);
    }
    return { jobs: kept, truncated: [...truncated], generatedAt: new Date().toISOString() };
  }

  /**
   * Counts running turns and the jobs waiting for a human, for the sidebar.
   * @param user - Signed-in member.
   * @param organizationId - Organization of the page.
   * @returns Running and waiting counts.
   */
  async summary(user: Me, organizationId: string): Promise<AgentJobsSummary> {
    const membership = sessionMembership(user.id, organizationId);
    const [sessions, resources, merges] = await Promise.all([
      sql<{ running: string; waiting: string }>`
        select
          count(*) filter (where sessions.status = 'running' and sessions.activity <> 'needs_input') as running,
          count(*) filter (where sessions.status = 'waiting_permission' or sessions.activity = 'needs_input') as waiting
        from sessions
        where (sessions.status in ${LIVE} or sessions.activity = 'needs_input') and ${membership}
      `.execute(this.db),
      sql<{ waiting: string }>`
        select count(*) as waiting
        from resource_requests join sessions on sessions.id = resource_requests.session_id
        where resource_requests.state = 'pending' and ${membership}
      `.execute(this.db),
      sql<{ waiting: string }>`
        select count(*) as waiting
        from pull_request_merge_requests as request
        join sessions on sessions.id = request.session_id
        where request.state = 'pending' and ${membership}
      `.execute(this.db),
    ]);
    return {
      running: Number(sessions.rows[0]?.running ?? 0),
      waiting:
        Number(sessions.rows[0]?.waiting ?? 0) +
        Number(resources.rows[0]?.waiting ?? 0) +
        Number(merges.rows[0]?.waiting ?? 0),
    };
  }

  private async liveSessions(
    db: DbOrTx,
    user: Me,
    organizationId: string,
  ): Promise<{ jobs: AgentJob[]; queueSessions: string[] }> {
    // Each group has its own limit, so a busy running group cannot hide waiting rows.
    const running = await liveSessionsQuery(user.id, organizationId, 'running').execute(db);
    const waiting = await liveSessionsQuery(user.id, organizationId, 'waiting').execute(db);
    const rows = [...running.rows, ...waiting.rows];
    const queueSessions = rows
      .filter((row) => row.status === 'running' || row.status === 'waiting_permission')
      .map((row) => row.session_id);
    const jobs = rows.map((row): AgentJob => {
      const base = {
        title: sessionTitle(row),
        ...sessionFields(row),
        pullRequestNumber: null,
        commandId: null,
        automationId: null,
      };
      if (row.status === 'waiting_permission') {
        return {
          ...base,
          id: `permission:${row.session_id}`,
          group: 'waiting',
          kind: 'permission',
          detail: oneLine(row.permission_title),
          since: iso(row.permission_ts ?? row.last_activity_at),
          actions: { ...NO_ACTIONS, stopTurn: row.can_prompt },
        };
      }
      if (row.activity === 'needs_input') {
        return {
          ...base,
          id: `input:${row.session_id}`,
          group: 'waiting',
          kind: 'input',
          detail: null,
          since: iso(row.last_activity_at),
          actions: NO_ACTIONS,
        };
      }
      return {
        ...base,
        id: `turn:${row.session_id}`,
        group: 'running',
        kind: 'turn',
        detail: oneLine(row.tool_title),
        since: iso(row.turn_ts ?? row.last_activity_at),
        actions: { ...NO_ACTIONS, stopTurn: row.can_prompt },
      };
    });
    return { jobs, queueSessions };
  }

  private async resourceRequests(
    db: DbOrTx,
    user: Me,
    organizationId: string,
  ): Promise<AgentJob[]> {
    const { rows } = await sql<
      SessionColumns & {
        id: string;
        cpus: number;
        memory_bytes: string;
        reason: string | null;
        created_at: Date;
      }
    >`
      select ${SESSION_COLUMNS}, request.id, request.cpus, request.memory_bytes, request.reason,
        request.created_at, owner.id as person_id, owner.display_name as person_name,
        owner.email as person_email, false as can_prompt
      from resource_requests as request
      join sessions on sessions.id = request.session_id
      left join projects on projects.id = sessions.project_id
      join users as owner on owner.id = sessions.owner_id
      where request.state = 'pending' and ${sessionMembership(user.id, organizationId)}
      order by request.created_at desc
      limit ${AGENT_JOBS_GROUP_LIMIT + 1}
    `.execute(db);
    return rows.map((row) => ({
      id: `resource:${row.id}`,
      group: 'waiting',
      kind: 'resource',
      title: sessionTitle(row),
      detail: `Requests ${formatSandboxCompute({ cpus: row.cpus, memoryBytes: Number(row.memory_bytes) })}${row.reason === null ? '' : `: ${oneLine(row.reason) ?? ''}`}`,
      ...sessionFields(row),
      since: iso(row.created_at),
      pullRequestNumber: null,
      commandId: null,
      automationId: null,
      actions: NO_ACTIONS,
    }));
  }

  private async mergeRequests(db: DbOrTx, user: Me, organizationId: string): Promise<AgentJob[]> {
    const { rows } = await sql<
      SessionColumns & {
        id: string;
        origin: 'person' | 'agent';
        number: number;
        method: string;
        note: string | null;
        created_at: Date;
        pull_title: string | null;
      }
    >`
      select ${SESSION_COLUMNS}, request.id, request.origin,
        request.pull_request_number as number, request.method, request.note,
        request.created_at, pull.title as pull_title,
        requester.id as person_id, requester.display_name as person_name,
        requester.email as person_email, false as can_prompt
      from pull_request_merge_requests as request
      join sessions on sessions.id = request.session_id
      left join projects on projects.id = sessions.project_id
      left join users as requester on requester.id = request.requester_id
      left join pull_requests as pull
        on pull.session_id = request.session_id and pull.number = request.pull_request_number
      where request.state = 'pending' and ${sessionMembership(user.id, organizationId)}
      order by request.created_at desc
      limit ${AGENT_JOBS_GROUP_LIMIT + 1}
    `.execute(db);
    return rows.map((row) => {
      const asker = row.origin === 'agent' ? 'The agent asks' : 'Asks';
      const note = row.note === null ? '' : `: ${oneLine(row.note) ?? ''}`;
      return {
        id: `merge:${row.id}`,
        group: 'waiting',
        kind: 'merge',
        title: `#${String(row.number)} ${oneLine(row.pull_title) ?? sessionTitle(row)}`,
        detail: `${asker} to ${MERGE_LABELS[row.method] ?? 'merge'}${note}`,
        ...sessionFields(row),
        since: iso(row.created_at),
        pullRequestNumber: row.number,
        commandId: null,
        automationId: null,
        actions: NO_ACTIONS,
      };
    });
  }

  private async queuedPrompts(
    db: DbOrTx,
    user: Me,
    sessionIds: readonly string[],
  ): Promise<AgentJob[]> {
    if (sessionIds.length === 0) return [];
    const { rows } = await queuedPromptsQuery(user.id, sessionIds).execute(db);
    return rows.map((row) => ({
      id: `prompt:${row.command_id}`,
      group: 'queued',
      kind: 'prompt',
      title: oneLine(row.edited ?? row.text, 160) ?? 'Prompt with attachments',
      detail: sessionTitle(row),
      ...sessionFields(row),
      since: iso(row.ts),
      pullRequestNumber: null,
      commandId: row.command_id,
      automationId: null,
      actions: { ...NO_ACTIONS, cancelPrompt: row.can_prompt },
    }));
  }

  private canPause(user: Me, row: { role: OrganizationRole | null; owner: string }): boolean {
    return isAllowed(
      { role: row.role, instanceAdmin: user.admin === true, projectCreator: row.owner === user.id },
      'project.automations.manage',
    );
  }

  private async scheduledAutomations(
    db: DbOrTx,
    user: Me,
    organizationId: string,
  ): Promise<AgentJob[]> {
    const { rows } = await sql<{
      id: string;
      name: string;
      cron: string;
      time_zone: string;
      agent: unknown;
      project_id: string;
      project_name: string;
      project_owner: string;
      role: OrganizationRole | null;
      person_id: string;
      person_name: string | null;
      person_email: string;
    }>`
      select automation.id, automation.name, automation.cron, automation.time_zone,
        automation.agent, projects.id as project_id, projects.name as project_name,
        projects.owner_id as project_owner, member.role, creator.id as person_id,
        creator.display_name as person_name, creator.email as person_email
      from automations as automation
      join projects on projects.id = automation.project_id
      join users as creator on creator.id = automation.created_by
      left join organization_members as member
        on member.organization_id = projects.organization_id and member.user_id = ${user.id}
      where projects.organization_id = ${organizationId} and projects.archived_at is null
        and automation.enabled and automation.cron is not null and automation.time_zone is not null
        and ${projectMembership(user.id)}
    `.execute(db);
    const now = Date.now();
    const jobs: AgentJob[] = [];
    for (const row of rows) {
      const next = this.schedules.preview({ cron: row.cron, timeZone: row.time_zone }, 1)
        .nextRuns[0];
      if (next === undefined || Date.parse(next) - now > SCHEDULE_WINDOW_MS) continue;
      const agent = SessionAgentChoiceSchema.safeParse(row.agent);
      jobs.push({
        id: `automation:${row.id}`,
        group: 'scheduled',
        kind: 'automation_next',
        title: row.name,
        detail: null,
        sessionId: null,
        sessionRole: null,
        projectId: row.project_id,
        projectName: row.project_name,
        driver: agent.success ? (agent.data.driver ?? null) : null,
        personId: row.person_id,
        personName: row.person_name ?? row.person_email,
        since: iso(next),
        pullRequestNumber: null,
        commandId: null,
        automationId: row.id,
        actions: {
          ...NO_ACTIONS,
          pauseAutomation: this.canPause(user, { role: row.role, owner: row.project_owner }),
        },
      });
    }
    return jobs;
  }

  private async automationRuns(db: DbOrTx, user: Me, organizationId: string): Promise<AgentJob[]> {
    const { rows } = await sql<{
      id: string;
      automation_id: string;
      name: string;
      status: string;
      started_at: Date | null;
      scheduled_for: Date | null;
      session_id: string | null;
      session_role: SessionRole | null;
      driver: string | null;
      project_id: string;
      project_name: string;
      project_owner: string;
      role: OrganizationRole | null;
      person_id: string;
      person_name: string | null;
      person_email: string;
    }>`
      select run.id, run.automation_id, automation.name, run.status, run.started_at,
        run.scheduled_for, run.session_id, sessions.role as session_role, sessions.driver,
        projects.id as project_id, projects.name as project_name,
        projects.owner_id as project_owner, member.role, creator.id as person_id,
        creator.display_name as person_name, creator.email as person_email
      from automation_runs as run
      join automations as automation on automation.id = run.automation_id
      join projects on projects.id = automation.project_id
      join users as creator on creator.id = automation.created_by
      left join sessions on sessions.id = run.session_id
      left join organization_members as member
        on member.organization_id = projects.organization_id and member.user_id = ${user.id}
      where run.status in ('starting', 'running') and projects.organization_id = ${organizationId}
        and ${projectMembership(user.id)}
      order by coalesce(run.started_at, run.scheduled_for) desc
      limit ${AGENT_JOBS_GROUP_LIMIT + 1}
    `.execute(db);
    return rows.map((row): AgentJob => ({
      id: `automation_run:${row.id}`,
      group: 'scheduled',
      kind: 'automation_run',
      title: row.name,
      detail: row.status === 'starting' ? 'Starting' : 'Running',
      sessionId: row.session_id,
      sessionRole: row.session_role,
      projectId: row.project_id,
      projectName: row.project_name,
      driver: driverOf(row.driver),
      personId: row.person_id,
      personName: row.person_name ?? row.person_email,
      since: iso(row.started_at ?? row.scheduled_for ?? new Date()),
      pullRequestNumber: null,
      commandId: null,
      automationId: row.automation_id,
      actions: {
        ...NO_ACTIONS,
        pauseAutomation: this.canPause(user, { role: row.role, owner: row.project_owner }),
      },
    }));
  }

  private async reviews(db: DbOrTx, user: Me, organizationId: string): Promise<AgentJob[]> {
    const { rows } = await sql<
      SessionColumns & {
        id: string;
        status: string;
        pull_request_number: number;
        pull_request_title: string;
        reviewer: string | null;
        requested_at: Date;
        started_at: Date | null;
      }
    >`
      select ${SESSION_COLUMNS}, review.id, review.status, review.pull_request_number,
        review.pull_request_title, review.agent->>'driver' as reviewer, review.requested_at,
        review.started_at, owner.id as person_id, owner.display_name as person_name,
        owner.email as person_email, false as can_prompt
      from review_runs as review
      join sessions on sessions.id = review.session_id
      left join projects on projects.id = sessions.project_id
      join users as owner on owner.id = sessions.owner_id
      where review.status in ('requested', 'running') and review.archived_at is null
        and ${sessionMembership(user.id, organizationId)}
      order by review.requested_at desc
      limit ${AGENT_JOBS_GROUP_LIMIT + 1}
    `.execute(db);
    return rows.map((row) => ({
      id: `review:${row.id}`,
      group: 'review',
      kind: 'review',
      title: `#${String(row.pull_request_number)} ${row.pull_request_title}`,
      detail: row.status === 'requested' ? 'Requested' : 'Reviewing',
      ...sessionFields(row),
      driver: driverOf(row.reviewer) ?? driverOf(row.driver),
      since: iso(row.started_at ?? row.requested_at),
      pullRequestNumber: row.pull_request_number,
      commandId: null,
      automationId: null,
      actions: NO_ACTIONS,
    }));
  }
}
