import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  type Board,
  buildBoard,
  type CreateProjectRequestSchema,
  defaultProjectColor,
  type Project,
  projectInitial,
  type UpdateProjectRequestSchema,
} from '@app/protocol';
import { sql, type UpdateObject } from 'kysely';
import type { z } from 'zod';
import { EVENT_BUS, type EventBus } from '../bus/event-bus.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import type { Database, ProjectRow } from '../db/schema.js';
import type { Actor } from '../sessions/sessions.service.js';
import { SessionsService } from '../sessions/sessions.service.js';
import { DefaultBranchResolver } from './default-branch.js';
import { toProject } from './mappers.js';

/** Order of project names: ignores case and accents, like a person reading the list. */
const NAME_ORDER = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

/**
 * Projects: a repository and its settings, owned by one user. Creation,
 * listing, reading, updating (including archiving) and the board.
 *
 * @remarks
 * Every read and write is filtered by owner: another user's project is
 * "not found". Each change publishes `project.changed` after it is stored.
 */
@Injectable()
export class ProjectsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(EVENT_BUS) private readonly bus: EventBus,
    @Inject(DefaultBranchResolver) private readonly branches: DefaultBranchResolver,
    @Inject(SessionsService) private readonly sessions: SessionsService,
  ) {}

  /**
   * Creates a project.
   *
   * @remarks
   * Without `defaultBranch`, reads the repository's `HEAD` (falling back to
   * `main`); without `color` and `initial`, derives them from the name.
   *
   * @param actor - Owner.
   * @param request - Validated creation request.
   * @returns The new project.
   */
  async create(
    actor: Actor,
    request: z.output<typeof CreateProjectRequestSchema>,
  ): Promise<Project> {
    const defaultBranch = request.defaultBranch ?? (await this.branches.resolve(request.repoUrl));
    const row = await this.db
      .insertInto('projects')
      .values({
        id: randomUUID(),
        owner_id: actor.id,
        name: request.name,
        repo_url: request.repoUrl,
        default_branch: defaultBranch,
        branch_prefix: request.branchPrefix,
        color: request.color ?? defaultProjectColor(request.name),
        initial: request.initial ?? projectInitial(request.name),
        archived_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    this.bus.publish('project.changed', { projectId: row.id });
    return toProject(row);
  }

  /**
   * Lists the actor's projects, archived ones included, by name.
   *
   * @remarks
   * Sorted here rather than by Postgres, whose collation depends on the
   * server's locale support (the Alpine image sorts by code point, so `É`
   * comes after `z`).
   *
   * @param actor - Owner.
   * @returns Projects, sorted by name (ignoring case and accents), then id.
   */
  async list(actor: Actor): Promise<Project[]> {
    const rows = await this.db
      .selectFrom('projects')
      .selectAll()
      .where('owner_id', '=', actor.id)
      .execute();
    return rows
      .sort((a, b) => NAME_ORDER.compare(a.name, b.name) || a.id.localeCompare(b.id))
      .map(toProject);
  }

  /**
   * Reads one of the actor's projects.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @returns The project.
   * @throws NotFoundException when absent or owned by someone else.
   */
  async get(actor: Actor, projectId: string): Promise<Project> {
    return toProject(await this.requireOwned(actor, projectId));
  }

  /**
   * Updates a project's name, default branch, branch prefix, colour, initial
   * or archive state. The repository never changes.
   *
   * @remarks
   * `archived: true` keeps the first archive time when already archived.
   * A new branch prefix applies to sessions created afterwards; existing
   * branches keep their names.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param request - Validated update (at least one field).
   * @returns The updated project.
   * @throws NotFoundException when absent or owned by someone else.
   */
  async update(
    actor: Actor,
    projectId: string,
    request: z.output<typeof UpdateProjectRequestSchema>,
  ): Promise<Project> {
    const changes: UpdateObject<Database, 'projects'> = { updated_at: sql<Date>`now()` };
    if (request.name !== undefined) changes.name = request.name;
    if (request.defaultBranch !== undefined) changes.default_branch = request.defaultBranch;
    if (request.branchPrefix !== undefined) changes.branch_prefix = request.branchPrefix;
    if (request.color !== undefined) changes.color = request.color;
    if (request.initial !== undefined) changes.initial = request.initial;
    if (request.archived !== undefined) {
      changes.archived_at = request.archived ? sql<Date>`coalesce(archived_at, now())` : null;
    }
    const row = await this.db
      .updateTable('projects')
      .set(changes)
      .where('id', '=', projectId)
      .where('owner_id', '=', actor.id)
      .returningAll()
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Project not found');
    this.bus.publish('project.changed', { projectId });
    return toProject(row);
  }

  /**
   * Builds a project's board from its sessions (`buildBoard`).
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @returns The board: four columns in stage order.
   * @throws NotFoundException when absent or owned by someone else.
   */
  async board(actor: Actor, projectId: string): Promise<Board> {
    await this.requireOwned(actor, projectId);
    const sessions = await this.sessions.list(actor, { projectId, archived: false });
    return buildBoard(projectId, sessions);
  }

  /**
   * Reads one of the actor's projects as a row.
   *
   * @param actor - Owner.
   * @param projectId - Project id.
   * @param db - Connection or transaction to read with.
   * @returns The row.
   * @throws NotFoundException when absent or owned by someone else.
   */
  async requireOwned(actor: Actor, projectId: string, db: DbOrTx = this.db): Promise<ProjectRow> {
    const row = await db
      .selectFrom('projects')
      .selectAll()
      .where('id', '=', projectId)
      .where('owner_id', '=', actor.id)
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('Project not found');
    return row;
  }
}
