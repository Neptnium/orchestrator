import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  DEFAULT_MEMORY_TOOL_LIMIT,
  effectiveMemoryMode,
  MAX_MEMORY_LIST_LIMIT,
  MEMORY_AGENT_WRITE_WINDOW_SECONDS,
  MEMORY_AGENT_WRITES_PER_WINDOW,
  RUNNER_AUTH_HTTP_STATUS,
  type Me,
  type MemoryEntry,
  type MemoryEntryInput,
  type MemoryEntryPatch,
  type MemoryList,
  type MemoryListQuery,
  type MemoryToolRequest,
  type MemoryToolResult,
  type OrganizationMemoryPolicy,
  type ProjectMemoryMode,
  type ProjectMemorySettings,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { userActor, type AuditOrigin } from '../audit/audit-record.js';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import {
  organizationActor,
  organizationError,
  projectActor,
  requireAction,
  selectedOrganization,
} from '../organizations/organization-access.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import { effectiveAccess } from '../teams/effective-access.js';
import {
  activeEntries,
  lockProjectMemory,
  makeRoom,
  markUsed,
  redactEntryText,
  memoryModes,
  runnerEntry,
  searchWords,
  likePattern,
} from './memory-store.js';
import type { ProjectMemoryEntriesTable } from './memory-tables.js';

/** Organization roles that may read and manage project memory (`member` and up). */
const MEMORY_ROLES = ['owner', 'admin', 'member'] as const;

/** A stored entry with the names its view shows. */
type EntryRow = Selectable<ProjectMemoryEntriesTable> & {
  project_name: string;
  author_name: string | null;
  session_name: string | null;
};

/**
 * The people's view of an entry.
 *
 * @param row - Stored entry and names.
 * @returns The entry.
 */
function entryView(row: EntryRow): MemoryEntry {
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    text: row.text,
    kind: row.kind,
    status: row.status,
    pinned: row.pinned,
    author:
      row.author_kind === 'agent'
        ? { kind: 'agent', sessionId: row.source_session_id, sessionName: row.session_name }
        : { kind: 'person', userId: row.author_user_id, name: row.author_name },
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

/**
 * Entries with their project, author and session names.
 *
 * @param db - Connection or transaction.
 * @returns The base query, `projects` aliased as `projects`.
 */
function entriesWithNames(db: DbOrTx) {
  return db
    .selectFrom('project_memory_entries as entry')
    .innerJoin('projects', 'projects.id', 'entry.project_id')
    .leftJoin('users as author', 'author.id', 'entry.author_user_id')
    .leftJoin('sessions as source', 'source.id', 'entry.source_session_id')
    .selectAll('entry')
    .select([
      'projects.name as project_name',
      sql<string | null>`coalesce(author.display_name, author.email)`.as('author_name'),
      'source.name as session_name',
    ]);
}

/**
 * Project memory: the people's list and changes, each project's setting,
 * each organization's ceiling, and the agent command's requests.
 *
 * @remarks
 * Every change is audited in its transaction. Entry text is redacted of
 * the server's known secrets before it is stored. People reach only the
 * projects they may read with at least the `member` role; an agent only
 * its own session's project.
 */
@Injectable()
export class MemoryService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists entries across the projects the caller may read as a member, or
   * of one project.
   *
   * @param user - Caller.
   * @param query - Filters.
   * @returns The entries, the pending proposals count and whether more match.
   */
  async list(user: Me, query: MemoryListQuery): Promise<MemoryList> {
    const organizationId = selectedOrganization(user, query.organizationId);
    if (organizationId === null) return { entries: [], pendingCount: 0, truncated: false };
    const access = effectiveAccess(user.id, { kind: 'project', alias: 'projects' });
    const limit = query.limit ?? MAX_MEMORY_LIST_LIMIT;
    // Projects the caller reads with at least the member role, as projectActor and requireAction.
    const { projectId } = query;
    const visible = this.db
      .selectFrom('projects')
      .innerJoin('organization_members as membership', (join) =>
        join
          .onRef('membership.organization_id', '=', 'projects.organization_id')
          .on('membership.user_id', '=', user.id),
      )
      .select('projects.id')
      .where('projects.organization_id', '=', organizationId)
      .where('membership.role', 'in', MEMORY_ROLES)
      .where(access.read)
      .$if(projectId !== undefined, (q) => q.where('projects.id', '=', projectId ?? ''));
    let entries = entriesWithNames(this.db).where('entry.project_id', 'in', visible);
    if (query.kind !== undefined) entries = entries.where('entry.kind', '=', query.kind);
    if (query.status !== undefined) entries = entries.where('entry.status', '=', query.status);
    if (query.author !== undefined) entries = entries.where('entry.author_kind', '=', query.author);
    for (const word of searchWords(query.q ?? '')) {
      entries = entries.where('entry.text', 'ilike', likePattern(word));
    }
    const [rows, pending] = await Promise.all([
      entries
        .orderBy('entry.pinned', 'desc')
        .orderBy('entry.updated_at', 'desc')
        .orderBy('entry.id')
        .limit(limit + 1)
        .execute(),
      this.db
        .selectFrom('project_memory_entries')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('project_id', 'in', visible)
        .where('status', '=', 'proposed')
        .executeTakeFirstOrThrow(),
    ]);
    return {
      entries: rows.slice(0, limit).map(entryView),
      pendingCount: Number(pending.count),
      truncated: rows.length > limit,
    };
  }

  /**
   * Adds a person's entry, active at once.
   *
   * @param user - Caller (checked for `project.memory.manage`).
   * @param projectId - Project.
   * @param input - Entry.
   * @param origin - Request origin, for the audit log.
   * @returns The entry.
   * @throws HttpException 409 `memory_full` when the project is full.
   */
  async create(
    user: Me,
    projectId: string,
    input: MemoryEntryInput,
    origin: AuditOrigin,
  ): Promise<MemoryEntry> {
    return this.db.transaction().execute(async (tx) => {
      const organizationId = await this.requireProject(
        tx,
        user,
        projectId,
        'project.memory.manage',
      );
      await lockProjectMemory(tx, projectId);
      const evicted = await makeRoom(tx, projectId);
      const { id } = await tx
        .insertInto('project_memory_entries')
        .values({
          project_id: projectId,
          text: redactEntryText(input.text),
          kind: input.kind,
          status: 'active',
          pinned: input.pinned === true,
          author_kind: 'person',
          author_user_id: user.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const entry = await this.entry(tx, projectId, id);
      await this.audit.recordIn(tx, {
        action: 'memory.create',
        actor: userActor(user),
        organizationId,
        target: { kind: 'project', id: projectId },
        outcome: 'success',
        origin,
        metadata: { entryId: id, kind: entry.kind, pinned: entry.pinned, evicted },
      });
      return entry;
    });
  }

  /**
   * Edits, pins, accepts, archives or restores an entry.
   *
   * @param user - Caller (checked for `project.memory.manage`).
   * @param projectId - Project of the entry.
   * @param entryId - Entry.
   * @param patch - Change.
   * @param origin - Request origin, for the audit log.
   * @returns The entry.
   * @throws HttpException 404 when the entry is not the project's, 400 when
   *   pinning an entry that stays archived.
   */
  async update(
    user: Me,
    projectId: string,
    entryId: string,
    patch: MemoryEntryPatch,
    origin: AuditOrigin,
  ): Promise<MemoryEntry> {
    return this.db.transaction().execute(async (tx) => {
      const organizationId = await this.requireProject(
        tx,
        user,
        projectId,
        'project.memory.manage',
      );
      // A status change waits for adds that may evict archived entries, and they for it.
      if (patch.status !== undefined) await lockProjectMemory(tx, projectId);
      const current = await tx
        .selectFrom('project_memory_entries')
        .selectAll()
        .where('id', '=', entryId)
        .where('project_id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) throw new NotFoundException('No such memory entry');
      const status = patch.status ?? current.status;
      if (patch.pinned === true && status === 'archived') {
        throw apiError(400, 'An archived entry cannot be pinned', { code: 'memory_archived' });
      }
      const pinned = status === 'archived' ? false : (patch.pinned ?? current.pinned);
      await tx
        .updateTable('project_memory_entries')
        .set({
          ...(patch.text === undefined ? {} : { text: redactEntryText(patch.text) }),
          ...(patch.kind === undefined ? {} : { kind: patch.kind }),
          status,
          pinned,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', entryId)
        .execute();
      const action =
        current.status === 'proposed' && status === 'active'
          ? 'memory.accept'
          : current.status !== 'archived' && status === 'archived'
            ? 'memory.archive'
            : 'memory.update';
      await this.audit.recordIn(tx, {
        action,
        actor: userActor(user),
        organizationId,
        target: { kind: 'project', id: projectId },
        outcome: 'success',
        origin,
        metadata: {
          entryId,
          from: current.status,
          to: status,
          pinned,
          fields: Object.keys(patch).filter(
            (key) => patch[key as keyof MemoryEntryPatch] !== undefined,
          ),
        },
      });
      return this.entry(tx, projectId, entryId);
    });
  }

  /**
   * Deletes an entry; deleting a proposal rejects it.
   *
   * @param user - Caller (checked for `project.memory.manage`).
   * @param projectId - Project of the entry.
   * @param entryId - Entry.
   * @param origin - Request origin, for the audit log.
   * @throws HttpException 404 when the entry is not the project's.
   */
  async remove(user: Me, projectId: string, entryId: string, origin: AuditOrigin): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      const organizationId = await this.requireProject(
        tx,
        user,
        projectId,
        'project.memory.manage',
      );
      const deleted = await tx
        .deleteFrom('project_memory_entries')
        .where('id', '=', entryId)
        .where('project_id', '=', projectId)
        .returning(['status', 'author_kind'])
        .executeTakeFirst();
      if (deleted === undefined) throw new NotFoundException('No such memory entry');
      await this.audit.recordIn(tx, {
        action: 'memory.delete',
        actor: userActor(user),
        organizationId,
        target: { kind: 'project', id: projectId },
        outcome: 'success',
        origin,
        metadata: {
          entryId,
          status: deleted.status,
          author: deleted.author_kind,
          rejected: deleted.status === 'proposed',
        },
      });
    });
  }

  /**
   * Reads a project's memory setting.
   *
   * @param user - Caller (checked for `project.memory.read`).
   * @param projectId - Project.
   * @returns The setting, the organization's ceiling and the effective mode.
   */
  async settings(user: Me, projectId: string): Promise<ProjectMemorySettings> {
    await this.requireProject(this.db, user, projectId, 'project.memory.read');
    const modes = await memoryModes(this.db, projectId);
    if (modes === undefined) throw organizationError('not_found');
    return { ...modes };
  }

  /**
   * Sets a project's memory mode.
   *
   * @param user - Caller (checked for `project.settings.edit`).
   * @param projectId - Project.
   * @param mode - New mode.
   * @param origin - Request origin, for the audit log.
   * @returns The new settings.
   */
  async setMode(
    user: Me,
    projectId: string,
    mode: ProjectMemoryMode,
    origin: AuditOrigin,
  ): Promise<ProjectMemorySettings> {
    return this.db.transaction().execute(async (tx) => {
      const organizationId = await this.requireProject(
        tx,
        user,
        projectId,
        'project.settings.edit',
      );
      const before = await memoryModes(tx, projectId);
      const ceiling = before?.ceiling ?? 'auto';
      await tx
        .insertInto('project_memory_settings')
        .values({ project_id: projectId, mode })
        .onConflict((conflict) =>
          conflict.column('project_id').doUpdateSet({ mode, updated_at: sql<Date>`now()` }),
        )
        .execute();
      const after = { mode, ceiling, effectiveMode: effectiveMemoryMode(mode, ceiling) };
      await this.audit.recordIn(tx, {
        action: 'memory.settings_update',
        actor: userActor(user),
        organizationId,
        target: { kind: 'project', id: projectId },
        outcome: 'success',
        origin,
        metadata: { from: before?.mode ?? 'off', to: mode, effectiveMode: after.effectiveMode },
      });
      return after;
    });
  }

  /**
   * Reads an organization's memory ceiling.
   *
   * @param user - Caller (checked for `organization.read`).
   * @param organizationId - Organization.
   * @returns The policy.
   */
  async policy(user: Me, organizationId: string): Promise<OrganizationMemoryPolicy> {
    requireAction(await organizationActor(this.db, organizationId, user), 'organization.read');
    const row = await this.db
      .selectFrom('organization_memory_policies')
      .select('ceiling')
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return { ceiling: row?.ceiling ?? 'auto' };
  }

  /**
   * Sets an organization's memory ceiling.
   *
   * @param user - Caller (checked for `organization.policies.manage`).
   * @param organizationId - Organization.
   * @param policy - New policy.
   * @param origin - Request origin, for the audit log.
   * @returns The policy.
   */
  async setPolicy(
    user: Me,
    organizationId: string,
    policy: OrganizationMemoryPolicy,
    origin: AuditOrigin,
  ): Promise<OrganizationMemoryPolicy> {
    return this.db.transaction().execute(async (tx) => {
      requireAction(
        await organizationActor(tx, organizationId, user),
        'organization.policies.manage',
      );
      const before = await tx
        .selectFrom('organization_memory_policies')
        .select('ceiling')
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      await tx
        .insertInto('organization_memory_policies')
        .values({ organization_id: organizationId, ceiling: policy.ceiling })
        .onConflict((conflict) =>
          conflict
            .column('organization_id')
            .doUpdateSet({ ceiling: policy.ceiling, updated_at: sql<Date>`now()` }),
        )
        .execute();
      await this.audit.recordIn(tx, {
        action: 'memory.policy_update',
        actor: userActor(user),
        organizationId,
        target: { kind: 'organization', id: organizationId },
        outcome: 'success',
        origin,
        metadata: { from: before?.ceiling ?? 'auto', to: policy.ceiling },
      });
      return { ceiling: policy.ceiling };
    });
  }

  /**
   * Answers the agent command of a session the runner runs.
   *
   * @remarks
   * With the effective mode `off`, nothing is read or written. An `add` is
   * idempotent on its id, limited per session
   * ({@link MEMORY_AGENT_WRITES_PER_WINDOW}), redacted, and `proposed` in
   * `review` mode. Searches and lists return active entries only and mark
   * them used.
   *
   * @param grant - The runner's grant.
   * @param sessionId - Session that asks.
   * @param request - The command's request.
   * @returns The answer.
   * @throws HttpException 404 when the session is not the runner's or has
   *   no project, 429 past the rate limit, 409 when the project is full.
   */
  async runnerRequest(
    grant: RunnerGrant,
    sessionId: string,
    request: MemoryToolRequest,
  ): Promise<MemoryToolResult> {
    return this.db.transaction().execute(async (tx) => {
      const session = await this.runnerSession(tx, grant, sessionId, request.action === 'add');
      const modes = await memoryModes(tx, session.project_id);
      const mode = modes?.effectiveMode ?? 'off';
      if (mode === 'off') return { mode, entries: [], added: null, addOutcome: null };
      if (request.action !== 'add') {
        const rows = await activeEntries(
          tx,
          session.project_id,
          request.limit ?? DEFAULT_MEMORY_TOOL_LIMIT,
          request.action === 'search' ? searchWords(request.query) : [],
        );
        await markUsed(
          tx,
          rows.map((row) => row.id),
        );
        return { mode, entries: rows.map(runnerEntry), added: null, addOutcome: null };
      }
      // The receipt outlives its entry: a retry after a rejection recreates nothing.
      const receipt = await tx
        .selectFrom('project_memory_receipts as receipt')
        .leftJoin('project_memory_entries as entry', 'entry.id', 'receipt.entry_id')
        .selectAll('entry')
        .where('receipt.session_id', '=', sessionId)
        .where('receipt.request_id', '=', request.id)
        .executeTakeFirst();
      if (receipt !== undefined) {
        return receipt.id === null
          ? { mode, entries: [], added: null, addOutcome: 'removed' }
          : {
              mode,
              entries: [],
              added: runnerEntry(receipt as Selectable<ProjectMemoryEntriesTable>),
              addOutcome: 'retried',
            };
      }
      // Receipts count, so removing what a session added does not reopen its quota.
      const { count } = await tx
        .selectFrom('project_memory_receipts')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('session_id', '=', sessionId)
        .where(
          'created_at',
          '>',
          sql<Date>`now() - make_interval(secs => ${MEMORY_AGENT_WRITE_WINDOW_SECONDS})`,
        )
        .executeTakeFirstOrThrow();
      if (Number(count) >= MEMORY_AGENT_WRITES_PER_WINDOW) {
        throw apiError(
          429,
          `This session already added ${String(MEMORY_AGENT_WRITES_PER_WINDOW)} entries in the last hour. Try again later.`,
          { code: 'memory_rate_limited' },
        );
      }
      await lockProjectMemory(tx, session.project_id);
      const evicted = await makeRoom(tx, session.project_id);
      const status = mode === 'review' ? 'proposed' : 'active';
      const added = await tx
        .insertInto('project_memory_entries')
        .values({
          project_id: session.project_id,
          text: redactEntryText(request.text),
          kind: request.kind,
          status,
          author_kind: 'agent',
          source_session_id: sessionId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await tx
        .insertInto('project_memory_receipts')
        .values({ session_id: sessionId, request_id: request.id, entry_id: added.id })
        .execute();
      await this.audit.recordIn(tx, {
        action: status === 'proposed' ? 'memory.propose' : 'memory.create',
        actor: { kind: 'runner', sandboxId: grant.sandboxId, sessionId },
        organizationId: session.organization_id,
        target: { kind: 'project', id: session.project_id },
        outcome: 'success',
        metadata: { entryId: added.id, kind: added.kind, status, evicted },
      });
      return { mode, entries: [], added: runnerEntry(added), addOutcome: 'added' };
    });
  }

  /**
   * Checks the caller's action on a project the caller can see.
   *
   * @param db - Connection or transaction.
   * @param user - Caller.
   * @param projectId - Project.
   * @param action - Action to check.
   * @returns The project's organization.
   * @throws HttpException 404 when hidden, 403 when the role is too low.
   */
  private async requireProject(
    db: DbOrTx,
    user: Me,
    projectId: string,
    action: 'project.memory.read' | 'project.memory.manage' | 'project.settings.edit',
  ): Promise<string> {
    requireAction(await projectActor(db, projectId, user), action);
    const { organization_id: organizationId } = await db
      .selectFrom('projects')
      .select('organization_id')
      .where('id', '=', projectId)
      .executeTakeFirstOrThrow();
    return organizationId;
  }

  private async entry(db: DbOrTx, projectId: string, entryId: string): Promise<MemoryEntry> {
    const row = await entriesWithNames(db)
      .where('entry.id', '=', entryId)
      .where('entry.project_id', '=', projectId)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('No such memory entry');
    return entryView(row);
  }

  private async runnerSession(tx: Tx, grant: RunnerGrant, sessionId: string, write: boolean) {
    const refusal = await checkRunnerGrant(tx, grant, true);
    if (refusal !== null) {
      throw new HttpException(
        'Runner credential is no longer valid.',
        refusal === 'replaced' ? 401 : RUNNER_AUTH_HTTP_STATUS[refusal],
      );
    }
    const query = tx
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['sessions.id', 'sessions.project_id', 'projects.organization_id'])
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', grant.sandboxId)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      );
    // An add locks the session, so its rate limit counts each add once.
    const row = await (write ? query.forNoKeyUpdate('sessions') : query).executeTakeFirst();
    if (row?.project_id == null) {
      throw new NotFoundException('This session has no project, so it has no project memory');
    }
    return { ...row, project_id: row.project_id };
  }
}
