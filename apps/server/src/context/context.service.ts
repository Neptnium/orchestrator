import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  accessDenial,
  CONTEXT_VERSIONS_KEPT,
  IdSchema,
  MAX_CONTEXT_DOCUMENTS,
  MAX_CONTEXT_SEARCH_RESULTS,
  RUNNER_AUTH_HTTP_STATUS,
  utf8Bytes,
  type ContextDocument,
  type ContextDocumentInput,
  type ContextDocumentList,
  type ContextDocumentSummary,
  type ContextDocumentUpdate,
  type ContextRestore,
  type ContextScope,
  type ContextToolRequest,
  type ContextToolResult,
  type ContextVersion,
  type ContextVersionList,
  type Me,
} from '@app/protocol';
import { sql } from 'kysely';
import { AuditService } from '../audit/audit.service.js';
import { userActor, type AuditOrigin } from '../audit/audit-record.js';
import { apiError } from '../common/api-error.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { likePattern, searchWords } from '../memory/memory-store.js';
import { organizationActor, requireAction } from '../organizations/organization-access.js';
import { projectReferenceMembership } from '../organizations/resource-membership.js';
import { checkRunnerGrant, type RunnerGrant } from '../sandboxes/runner-tokens.js';
import { effectiveAccess } from '../teams/effective-access.js';
import {
  documentsInScope,
  lockOrganizationContext,
  recordRead,
  redactDocument,
  snippet,
} from './context-store.js';

/** A document row with the name of its last editor. */
interface DocumentRow {
  id: string;
  title: string;
  body: string;
  tags: string[];
  scope_kind: 'all' | 'projects';
  always_include: boolean;
  version: number;
  updated_at: Date;
  updated_by: string | null;
  updated_by_name: string | null;
  /** The scope's projects, read in the same statement as the body. */
  scope_project_ids: string[];
}

/** What the caller may see of the organization's projects. */
interface Reader {
  /** Whether the caller may edit documents (and so sees every one). */
  manager: boolean;
  /** Projects of the organization the caller can read. */
  readable: ReadonlySet<string>;
}

/**
 * Organization context: the people's documents (list, read, edit, history,
 * restore) and the agent command's requests.
 *
 * @remarks
 * Members read; admins edit. A member sees a document scoped to selected
 * projects only when they can read one of them, and only the projects they
 * can read are named. An agent reads only the documents in its session's
 * project scope. Titles and bodies are redacted of the server's known
 * secrets before storage, and every change is audited in its transaction.
 */
@Injectable()
export class ContextService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /**
   * Lists the documents the caller may see.
   *
   * @param user - Caller (checked for `organization.context.read`).
   * @param organizationId - Organization.
   * @returns The documents, most recently updated first.
   */
  async list(user: Me, organizationId: string): Promise<ContextDocumentList> {
    const reader = await this.reader(this.db, user, organizationId, 'organization.context.read');
    const rows = await this.rows(this.db, organizationId);
    const views = await this.views(this.db, rows, reader);
    return { documents: views.map(({ body: _body, ...summary }) => summary) };
  }

  /**
   * Reads a document with its body.
   *
   * @param user - Caller (checked for `organization.context.read`).
   * @param organizationId - Organization.
   * @param documentId - Document.
   * @returns The document.
   * @throws HttpException 404 when the caller may not see it.
   */
  async get(user: Me, organizationId: string, documentId: string): Promise<ContextDocument> {
    const reader = await this.reader(this.db, user, organizationId, 'organization.context.read');
    return this.visible(this.db, organizationId, documentId, reader);
  }

  /**
   * Creates a document (version 1).
   *
   * @param user - Caller (checked for `organization.context.manage`).
   * @param organizationId - Organization.
   * @param input - Document.
   * @param origin - Request origin, for the audit log.
   * @returns The document.
   * @throws HttpException 409 `context_full` past {@link MAX_CONTEXT_DOCUMENTS},
   *   400 for an unknown project or a document that no longer fits once redacted.
   */
  async create(
    user: Me,
    organizationId: string,
    input: ContextDocumentInput,
    origin: AuditOrigin,
  ): Promise<ContextDocument> {
    return this.db.transaction().execute(async (tx) => {
      const reader = await this.reader(tx, user, organizationId, 'organization.context.manage');
      const projectIds = await this.scopeProjects(tx, organizationId, input.scope, reader);
      const { title, body } = redactDocument(input);
      await lockOrganizationContext(tx, organizationId);
      const { count } = await tx
        .selectFrom('context_documents')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('organization_id', '=', organizationId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= MAX_CONTEXT_DOCUMENTS) {
        throw apiError(
          409,
          `The organization already has ${String(MAX_CONTEXT_DOCUMENTS)} documents. Delete one first.`,
          { code: 'context_full' },
        );
      }
      const { id } = await tx
        .insertInto('context_documents')
        .values({
          organization_id: organizationId,
          title,
          body,
          tags: input.tags,
          scope_kind: input.scope.kind,
          always_include: input.alwaysInclude,
          created_by: user.id,
          updated_by: user.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.writeScope(tx, id, projectIds);
      await this.writeVersion(tx, id, 1, 'created', null, user.id);
      await this.audit.recordIn(tx, {
        action: 'context.create',
        actor: userActor(user),
        organizationId,
        target: { kind: 'organization', id: organizationId },
        outcome: 'success',
        origin,
        metadata: this.auditFields(id, 1, input, body, projectIds),
      });
      return this.visible(tx, organizationId, id, reader);
    });
  }

  /**
   * Replaces a document, as a new version.
   *
   * @param user - Caller (checked for `organization.context.manage`).
   * @param organizationId - Organization.
   * @param documentId - Document.
   * @param update - The document and the version it was edited from.
   * @param origin - Request origin, for the audit log.
   * @returns The document.
   * @throws HttpException 409 `context_version_conflict` when another change landed first.
   */
  async update(
    user: Me,
    organizationId: string,
    documentId: string,
    update: ContextDocumentUpdate,
    origin: AuditOrigin,
  ): Promise<ContextDocument> {
    return this.db.transaction().execute(async (tx) => {
      const reader = await this.reader(tx, user, organizationId, 'organization.context.manage');
      const current = await this.lockDocument(tx, organizationId, documentId);
      this.checkVersion(current.version, update.expectedVersion);
      const input = update.document;
      const projectIds = await this.scopeProjects(tx, organizationId, input.scope, reader);
      const { title, body } = redactDocument(input);
      const version = current.version + 1;
      await this.writeDocument(tx, documentId, { ...input, title, body }, version, user.id);
      await this.writeScope(tx, documentId, projectIds);
      await this.writeVersion(tx, documentId, version, 'edited', null, user.id);
      await this.audit.recordIn(tx, {
        action: 'context.update',
        actor: userActor(user),
        organizationId,
        target: { kind: 'organization', id: organizationId },
        outcome: 'success',
        origin,
        metadata: this.auditFields(documentId, version, input, body, projectIds),
      });
      return this.visible(tx, organizationId, documentId, reader);
    });
  }

  /**
   * Restores an earlier version, as a new version. Projects deleted since
   * are dropped from its scope.
   *
   * @param user - Caller (checked for `organization.context.manage`).
   * @param organizationId - Organization.
   * @param documentId - Document.
   * @param restore - The version to restore and the current one.
   * @param origin - Request origin, for the audit log.
   * @returns The document.
   * @throws HttpException 404 for an unknown version, 409 on a version
   *   conflict or when none of the version's projects remains.
   */
  async restore(
    user: Me,
    organizationId: string,
    documentId: string,
    restore: ContextRestore,
    origin: AuditOrigin,
  ): Promise<ContextDocument> {
    return this.db.transaction().execute(async (tx) => {
      const reader = await this.reader(tx, user, organizationId, 'organization.context.manage');
      const current = await this.lockDocument(tx, organizationId, documentId);
      this.checkVersion(current.version, restore.expectedVersion);
      const old = await tx
        .selectFrom('context_document_versions')
        .selectAll()
        .where('document_id', '=', documentId)
        .where('version', '=', restore.version)
        .executeTakeFirst();
      if (old === undefined) throw new NotFoundException('No such version');
      let projectIds: string[] = [];
      if (old.scope_kind === 'projects') {
        if (old.project_ids.length > 0) {
          projectIds = (
            await tx
              .selectFrom('projects')
              .select('id')
              .where('organization_id', '=', organizationId)
              .where('id', 'in', old.project_ids)
              .execute()
          ).map((row) => row.id);
        }
        if (projectIds.length === 0) {
          throw apiError(409, 'None of the projects of that version exists anymore.', {
            code: 'context_scope_gone',
          });
        }
      }
      const version = current.version + 1;
      await this.writeDocument(
        tx,
        documentId,
        {
          title: old.title,
          body: old.body,
          tags: old.tags,
          scope: old.scope_kind === 'all' ? { kind: 'all' } : { kind: 'projects', projectIds },
          alwaysInclude: old.always_include,
        },
        version,
        user.id,
      );
      await this.writeScope(tx, documentId, projectIds);
      await this.writeVersion(tx, documentId, version, 'restored', restore.version, user.id);
      await this.audit.recordIn(tx, {
        action: 'context.restore',
        actor: userActor(user),
        organizationId,
        target: { kind: 'organization', id: organizationId },
        outcome: 'success',
        origin,
        metadata: { documentId, version, restoredFrom: restore.version },
      });
      return this.visible(tx, organizationId, documentId, reader);
    });
  }

  /**
   * Deletes a document and its history.
   *
   * @param user - Caller (checked for `organization.context.manage`).
   * @param organizationId - Organization.
   * @param documentId - Document.
   * @param origin - Request origin, for the audit log.
   * @throws HttpException 404 for an unknown document.
   */
  async remove(
    user: Me,
    organizationId: string,
    documentId: string,
    origin: AuditOrigin,
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await this.reader(tx, user, organizationId, 'organization.context.manage');
      const deleted = await tx
        .deleteFrom('context_documents')
        .where('id', '=', documentId)
        .where('organization_id', '=', organizationId)
        .returning(['version'])
        .executeTakeFirst();
      if (deleted === undefined) throw new NotFoundException('No such document');
      await this.audit.recordIn(tx, {
        action: 'context.delete',
        actor: userActor(user),
        organizationId,
        target: { kind: 'organization', id: organizationId },
        outcome: 'success',
        origin,
        metadata: { documentId, version: deleted.version },
      });
    });
  }

  /**
   * A document's history, newest first.
   *
   * @param user - Caller (checked for `organization.context.read`).
   * @param organizationId - Organization.
   * @param documentId - Document.
   * @returns The versions kept.
   */
  async versions(
    user: Me,
    organizationId: string,
    documentId: string,
  ): Promise<ContextVersionList> {
    const reader = await this.reader(this.db, user, organizationId, 'organization.context.read');
    await this.visible(this.db, organizationId, documentId, reader);
    const rows = await this.versionRows(this.db, documentId).execute();
    return {
      versions: rows
        .filter((row) => this.mayReadVersion(row, reader))
        .map((row) => this.versionSummary(row)),
    };
  }

  /**
   * One version with its content.
   *
   * @param user - Caller (checked for `organization.context.read`).
   * @param organizationId - Organization.
   * @param documentId - Document.
   * @param version - Version.
   * @returns The version.
   * @throws HttpException 404 for an unknown version.
   */
  async version(
    user: Me,
    organizationId: string,
    documentId: string,
    version: number,
  ): Promise<ContextVersion> {
    const reader = await this.reader(this.db, user, organizationId, 'organization.context.read');
    await this.visible(this.db, organizationId, documentId, reader);
    const row = await this.versionRows(this.db, documentId)
      .where('version.version', '=', version)
      .executeTakeFirst();
    if (row === undefined || !this.mayReadVersion(row, reader)) {
      throw new NotFoundException('No such version');
    }
    return {
      ...this.versionSummary(row),
      body: row.body,
      tags: row.tags,
      alwaysInclude: row.always_include,
    };
  }

  /**
   * Answers the agent command of a session the runner runs: documents in
   * the scope of the session's project only.
   *
   * @param grant - The runner's grant.
   * @param sessionId - Session that asks.
   * @param request - The command's request.
   * @returns The answer.
   * @throws HttpException 404 when the session is not the runner's or has no
   *   project, or the document is not in scope.
   */
  async runnerRequest(
    grant: RunnerGrant,
    sessionId: string,
    request: ContextToolRequest,
  ): Promise<ContextToolResult> {
    const session = await this.runnerSession(grant, sessionId);
    const scoped = documentsInScope(this.db, session.organization_id, session.project_id);
    if (request.action === 'read') {
      const name = request.document;
      const byId = IdSchema.safeParse(name.toLowerCase());
      const row = await scoped
        .where((eb) =>
          byId.success
            ? eb('document.id', '=', byId.data)
            : eb(sql`lower(document.title)`, '=', name.toLowerCase()),
        )
        .executeTakeFirst();
      if (row === undefined) {
        throw new NotFoundException(
          'No document with that id or title is available to this project. Run orch-context list.',
        );
      }
      await recordRead(this.db, row.id, sessionId);
      return {
        documents: [],
        document: {
          id: row.id,
          title: row.title,
          tags: row.tags,
          version: row.version,
          body: row.body,
        },
      };
    }
    const words = request.action === 'search' ? searchWords(request.query) : [];
    let query = scoped;
    for (const word of words) {
      const pattern = likePattern(word);
      query = query.where((eb) =>
        eb.or([
          eb('document.title', 'ilike', pattern),
          eb('document.body', 'ilike', pattern),
          eb(sql`array_to_string(document.tags, ' ')`, 'ilike', pattern),
        ]),
      );
    }
    const rows = await (
      request.action === 'search' ? query.limit(MAX_CONTEXT_SEARCH_RESULTS) : query
    ).execute();
    return {
      documents: rows.map((row) => ({
        id: row.id,
        title: row.title,
        tags: row.tags,
        bytes: utf8Bytes(row.body),
        snippet: request.action === 'search' ? snippet(row.body, words) : null,
      })),
      document: null,
    };
  }

  /*
   * Helpers.
   */

  private async reader(
    db: DbOrTx,
    user: Me,
    organizationId: string,
    action: 'organization.context.read' | 'organization.context.manage',
  ): Promise<Reader> {
    const actor = await organizationActor(db, organizationId, user);
    requireAction(actor, action);
    const access = effectiveAccess(user.id, { kind: 'project', alias: 'projects' });
    const readable = await db
      .selectFrom('projects')
      .select('projects.id')
      .where('projects.organization_id', '=', organizationId)
      .where(access.read)
      .execute();
    return {
      manager: accessDenial(actor, 'organization.context.manage') === null,
      readable: new Set(readable.map((row) => row.id)),
    };
  }

  private rows(db: DbOrTx, organizationId: string, documentId?: string) {
    return db
      .selectFrom('context_documents as document')
      .leftJoin('users as editor', 'editor.id', 'document.updated_by')
      .select([
        'document.id',
        'document.title',
        'document.body',
        'document.tags',
        'document.scope_kind',
        'document.always_include',
        'document.version',
        'document.updated_at',
        'document.updated_by',
        sql<string | null>`coalesce(editor.display_name, editor.email)`.as('updated_by_name'),
        // One statement for the body and its scope: an edit that lands between two
        // statements cannot pair a new scope with an old body.
        sql<string[]>`coalesce(
          (select array_agg(scoped.project_id) from context_document_projects as scoped
           where scoped.document_id = document.id),
          '{}'
        )`.as('scope_project_ids'),
      ])
      .where('document.organization_id', '=', organizationId)
      .$if(documentId !== undefined, (q) => q.where('document.id', '=', documentId ?? ''))
      .orderBy('document.updated_at', 'desc')
      .orderBy('document.id')
      .execute() as Promise<DocumentRow[]>;
  }

  // The documents the reader may see, as views with their bodies.
  private async views(
    db: DbOrTx,
    rows: readonly DocumentRow[],
    reader: Reader,
  ): Promise<ContextDocument[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.id);
    const projectIds = [...new Set(rows.flatMap((row) => row.scope_project_ids))];
    const [names, reads] = await Promise.all([
      // Names only, for display; visibility uses each row's own scope.
      projectIds.length === 0
        ? Promise.resolve([])
        : db
            .selectFrom('projects')
            .select(['id', 'name'])
            .where('id', 'in', projectIds)
            .orderBy('name')
            .execute(),
      db
        .selectFrom('context_document_reads')
        .select(['document_id', (eb) => eb.fn.countAll<string>().as('count')])
        .where('document_id', 'in', ids)
        .where('read_at', '>', sql<Date>`now() - interval '7 days'`)
        .groupBy('document_id')
        .execute(),
    ]);
    const readCounts = new Map(reads.map((row) => [row.document_id, Number(row.count)]));
    const views: ContextDocument[] = [];
    for (const row of rows) {
      const scope = new Set(row.scope_project_ids);
      const shown = names.filter(
        (project) => scope.has(project.id) && reader.readable.has(project.id),
      );
      if (row.scope_kind === 'projects' && !reader.manager && shown.length === 0) continue;
      const summary: ContextDocumentSummary = {
        id: row.id,
        title: row.title,
        tags: row.tags,
        scope:
          row.scope_kind === 'all'
            ? { kind: 'all' }
            : {
                kind: 'projects',
                projects: shown.map(({ id, name }) => ({ id, name })),
                hiddenCount: scope.size - shown.length,
              },
        alwaysInclude: row.always_include,
        version: row.version,
        bytes: utf8Bytes(row.body),
        updatedAt: row.updated_at.toISOString(),
        updatedBy: { userId: row.updated_by, name: row.updated_by_name },
        readsThisWeek: readCounts.get(row.id) ?? 0,
      };
      views.push({ ...summary, body: row.body });
    }
    return views;
  }

  private async visible(
    db: DbOrTx,
    organizationId: string,
    documentId: string,
    reader: Reader,
  ): Promise<ContextDocument> {
    const [view] = await this.views(db, await this.rows(db, organizationId, documentId), reader);
    if (view === undefined) throw new NotFoundException('No such document');
    return view;
  }

  // Checks a scope's projects belong to the organization and the editor reads them.
  private async scopeProjects(
    tx: Tx,
    organizationId: string,
    scope: ContextScope,
    reader: Reader,
  ): Promise<string[]> {
    if (scope.kind === 'all') return [];
    const ids = scope.projectIds.map((id) => id.toLowerCase());
    if (ids.some((id) => !reader.readable.has(id))) {
      throw apiError(400, 'A project of the scope does not exist or is not visible to you.', {
        code: 'context_unknown_project',
      });
    }
    const found = await tx
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .execute();
    if (found.length !== ids.length) {
      throw apiError(400, 'A project of the scope does not exist or is not visible to you.', {
        code: 'context_unknown_project',
      });
    }
    return ids;
  }

  private async lockDocument(tx: Tx, organizationId: string, documentId: string) {
    const row = await tx
      .selectFrom('context_documents')
      .select(['id', 'version'])
      .where('id', '=', documentId)
      .where('organization_id', '=', organizationId)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new NotFoundException('No such document');
    return row;
  }

  private checkVersion(current: number, expected: number): void {
    if (current !== expected) {
      throw apiError(
        409,
        `The document changed since you opened it (now version ${String(current)}). Reload it.`,
        { code: 'context_version_conflict', version: current },
      );
    }
  }

  private async writeDocument(
    tx: Tx,
    documentId: string,
    document: ContextDocumentInput,
    version: number,
    userId: string,
  ): Promise<void> {
    await tx
      .updateTable('context_documents')
      .set({
        title: document.title,
        body: document.body,
        tags: document.tags,
        scope_kind: document.scope.kind,
        always_include: document.alwaysInclude,
        version,
        updated_by: userId,
        updated_at: sql<Date>`now()`,
      })
      .where('id', '=', documentId)
      .execute();
  }

  private async writeScope(tx: Tx, documentId: string, projectIds: readonly string[]) {
    await tx
      .deleteFrom('context_document_projects')
      .where('document_id', '=', documentId)
      .execute();
    if (projectIds.length > 0) {
      await tx
        .insertInto('context_document_projects')
        .values(projectIds.map((projectId) => ({ document_id: documentId, project_id: projectId })))
        .execute();
    }
  }

  // Copies the document as it now is into its history and prunes old versions.
  private async writeVersion(
    tx: Tx,
    documentId: string,
    version: number,
    change: 'created' | 'edited' | 'restored',
    restoredFrom: number | null,
    userId: string,
  ): Promise<void> {
    await sql`
      insert into context_document_versions (
        document_id, version, change, restored_from, title, body, tags, scope_kind,
        project_ids, always_include, changed_by
      )
      select d.id, ${version}, ${change}, ${restoredFrom}, d.title, d.body, d.tags, d.scope_kind,
        coalesce(
          (select array_agg(p.project_id order by p.project_id)
           from context_document_projects as p where p.document_id = d.id),
          '{}'
        ),
        d.always_include, ${userId}
      from context_documents as d where d.id = ${documentId}
    `.execute(tx);
    await tx
      .deleteFrom('context_document_versions')
      .where('document_id', '=', documentId)
      .where('version', '<=', version - CONTEXT_VERSIONS_KEPT)
      .execute();
  }

  // A member reads a version only under that version's own scope; admins read every one.
  private mayReadVersion(
    row: { scope_kind: 'all' | 'projects'; project_ids: string[] },
    reader: Reader,
  ): boolean {
    return (
      reader.manager ||
      row.scope_kind === 'all' ||
      row.project_ids.some((id) => reader.readable.has(id))
    );
  }

  private versionRows(db: DbOrTx, documentId: string) {
    return db
      .selectFrom('context_document_versions as version')
      .leftJoin('users as editor', 'editor.id', 'version.changed_by')
      .selectAll('version')
      .select(sql<string | null>`coalesce(editor.display_name, editor.email)`.as('changed_by_name'))
      .where('version.document_id', '=', documentId)
      .orderBy('version.version', 'desc');
  }

  private versionSummary(row: {
    version: number;
    change: 'created' | 'edited' | 'restored';
    restored_from: number | null;
    title: string;
    body: string;
    changed_at: Date;
    changed_by: string | null;
    changed_by_name: string | null;
  }) {
    return {
      version: row.version,
      change: row.change,
      restoredFrom: row.restored_from,
      title: row.title,
      bytes: utf8Bytes(row.body),
      changedAt: row.changed_at.toISOString(),
      changedBy: { userId: row.changed_by, name: row.changed_by_name },
    };
  }

  private auditFields(
    documentId: string,
    version: number,
    input: ContextDocumentInput,
    body: string,
    projectIds: readonly string[],
  ) {
    return {
      documentId,
      version,
      bytes: utf8Bytes(body),
      scope: input.scope.kind,
      projects: projectIds.length,
      tags: input.tags.length,
      alwaysInclude: input.alwaysInclude,
    };
  }

  private async runnerSession(grant: RunnerGrant, sessionId: string) {
    const refusal = await checkRunnerGrant(this.db, grant);
    if (refusal !== null) {
      throw new HttpException(
        'Runner credential is no longer valid.',
        refusal === 'replaced' ? 401 : RUNNER_AUTH_HTTP_STATUS[refusal],
      );
    }
    const row = await this.db
      .selectFrom('sessions')
      .innerJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['projects.id as project_id', 'projects.organization_id'])
      .where('sessions.id', '=', sessionId)
      .where('sessions.sandbox_id', '=', grant.sandboxId)
      .where((eb) =>
        projectReferenceMembership(eb.ref('sessions.owner_id'), eb.ref('sessions.project_id')),
      )
      .executeTakeFirst();
    if (row === undefined) {
      throw new NotFoundException('This session has no project, so it has no organization context');
    }
    return row;
  }
}
