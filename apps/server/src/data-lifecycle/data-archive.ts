import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { artifactBlobKey } from '@app/protocol';
import { sql, type RawBuilder } from 'kysely';
import { toAuditEvent } from '../audit/audit-record.js';
import type { AuditEventsTable } from '../audit/audit-tables.js';
import { attachmentBlobKey, attachmentBlobPrefix } from '../blob/attachment-blob.js';
import { type BlobStore, exactSize } from '../blob/blob-store.js';
import type { Tx } from '../db/database.js';
import type { Selectable } from 'kysely';
import {
  projectMembership,
  projectReferenceMembership,
  sessionMembership,
} from '../organizations/resource-membership.js';
import type { DataScope } from './data-scope.js';

const PAGE = 200;
const BLOCK = 512;
const CHUNK = 1024 * 1024;

type Entry = { path: string; size: number; contents: AsyncIterable<Buffer> };

function json(path: string, value: unknown): Entry {
  const contents = Buffer.from(JSON.stringify(value) + '\n');
  return { path, size: contents.length, contents: Readable.from([contents]) };
}

// POSIX ustar, with regular files and application-generated ASCII paths only.
async function* tar(entries: AsyncIterable<Entry>): AsyncGenerator<Buffer> {
  for await (const { path, size, contents } of entries) {
    if (path.length > 100 || size > 0o77777777777) throw new Error('Archive member is too large');
    const header = Buffer.alloc(BLOCK);
    header.write(path, 0, 'ascii');
    header.write('0000600', 100, 'ascii');
    header.write('0000000', 108, 'ascii');
    header.write('0000000', 116, 'ascii');
    header.write(size.toString(8).padStart(11, '0'), 124, 'ascii');
    header.write('00000000000', 136, 'ascii');
    header.fill(32, 148, 156);
    header.write('0', 156, 'ascii');
    header.write('ustar\0' + '00', 257, 'ascii');
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
    yield header;
    yield* exactSize(contents, size);
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (padding > 0) yield Buffer.alloc(padding);
  }
  yield Buffer.alloc(2 * BLOCK);
}

async function* pages<R extends { id: string }>(
  tx: Tx,
  selection: RawBuilder<unknown>,
  idType: 'uuid' | 'bigint' = 'uuid',
): AsyncGenerator<R> {
  let after: string | null = null;
  for (;;) {
    const { rows }: { rows: R[] } = await sql<R>`
      select * from (${selection}) entries
      where (${after}::${sql.raw(idType)} is null or id > ${after}::${sql.raw(idType)})
      order by id limit ${PAGE}
    `.execute(tx);
    yield* rows;
    if (rows.length < PAGE) return;
    after = rows.at(-1)?.id ?? null;
  }
}

async function* entries(
  tx: Tx,
  blobs: BlobStore,
  userId: string,
  scope: DataScope,
  projectIds: Set<string>,
): AsyncGenerator<Entry> {
  const track = (projectId: string | null): void => {
    if (scope === null && projectId !== null) projectIds.add(projectId);
  };
  const sessionScope =
    scope === null
      ? sql`s.owner_id = ${userId} and ${projectReferenceMembership(userId, sql.ref('s.project_id'))}`
      : sql`p.organization_id = ${scope} and (s.role <> 'orchestrator' or s.owner_id = ${userId})`;
  const sessions = sql`select s.* from sessions s left join projects p on p.id = s.project_id
    where ${sessionScope}`;
  const rawSessionAccess =
    scope !== null
      ? sql`true`
      : sql`(s.project_id is null or exists (
    select 1 from organization_members m join projects p on p.organization_id = m.organization_id
    where p.id = s.project_id and m.user_id = ${userId} and m.role in ('owner', 'admin', 'member')
  ))`;

  yield json('manifest.json', {
    version: 1,
    scope: scope === null ? 'account' : 'organization',
    id: scope ?? userId,
    exportedAt: new Date().toISOString(),
  });
  if (scope === null) {
    const account = await tx
      .selectFrom('users')
      .select(['id', 'email', 'instance_admin', 'created_at', 'current_organization_id'])
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    yield json('settings/account.json', account);
    yield json(
      'settings/memberships.json',
      await tx
        .selectFrom('organization_members')
        .selectAll()
        .where('user_id', '=', userId)
        .execute(),
    );
    yield json(
      'settings/agent-accounts.json',
      await tx
        .selectFrom('agent_accounts as account')
        .leftJoin('agent_account_defaults as preference', (join) =>
          join
            .onRef('preference.account_id', '=', 'account.id')
            .onRef('preference.user_id', '=', 'account.user_id'),
        )
        .select([
          'account.id',
          'account.agent',
          'account.kind',
          'account.label',
          'account.created_at',
          'account.last_sign_in_at',
          sql<boolean>`preference.account_id is not null`.as('is_default'),
        ])
        .where('account.user_id', '=', userId)
        .execute(),
    );
    yield json(
      'settings/personal-tokens.json',
      await tx
        .selectFrom('personal_access_tokens')
        .select(['id', 'name', 'scopes', 'created_at', 'expires_at', 'last_used_at'])
        .where('user_id', '=', userId)
        .execute(),
    );
    const destinations = await tx
      .selectFrom('chat_notification_destinations')
      .select(['id', 'project_id', 'provider', 'kind', 'approvals'])
      .where('user_id', '=', userId)
      .where((eb) => projectReferenceMembership(userId, eb.ref('project_id')))
      .execute();
    for (const { project_id } of destinations) track(project_id);
    yield json('settings/chat-notifications.json', destinations);
    yield json(
      'settings/model-catalogs.json',
      await tx
        .selectFrom('driver_model_catalogs')
        .selectAll()
        .where('user_id', '=', userId)
        .execute(),
    );
    const usage = await tx
      .selectFrom('usage_reports')
      .selectAll()
      .where('user_id', '=', userId)
      .where('source_known', '=', true)
      .where((eb) => projectReferenceMembership(userId, eb.ref('project_id')))
      .execute();
    for (const { project_id } of usage) track(project_id);
    yield json('settings/usage.json', usage);
  } else {
    yield json(
      'settings/organization.json',
      await tx
        .selectFrom('organizations')
        .selectAll()
        .where('id', '=', scope)
        .executeTakeFirstOrThrow(),
    );
    yield json(
      'settings/memberships.json',
      await tx
        .selectFrom('organization_members')
        .selectAll()
        .where('organization_id', '=', scope)
        .orderBy('user_id')
        .execute(),
    );
    yield json(
      'settings/repository-grants.json',
      await tx
        .selectFrom('repository_grants')
        .select(['id', 'connection_id', 'pattern', 'created_at'])
        .where('organization_id', '=', scope)
        .orderBy('id')
        .execute(),
    );
    for await (const project of pages(
      tx,
      sql`select * from projects where organization_id = ${scope}`,
    )) {
      yield json(`projects/${project.id}/settings.json`, project);
      yield json(
        `projects/${project.id}/environment-names.json`,
        await tx
          .selectFrom('project_environment')
          .select('name')
          .where('project_id', '=', project.id)
          .execute(),
      );
      yield json(
        `projects/${project.id}/webhooks.json`,
        await tx
          .selectFrom('project_webhooks')
          .select(['id', 'origin', 'events', 'created_at'])
          .where('project_id', '=', project.id)
          .execute(),
      );
      yield json(
        `projects/${project.id}/issue-tracker.json`,
        (await tx
          .selectFrom('project_issue_trackers')
          .select(['id', 'provider', 'scope'])
          .where('project_id', '=', project.id)
          .executeTakeFirst()) ?? null,
      );
      yield json(
        `projects/${project.id}/cues.json`,
        await tx.selectFrom('cues').selectAll().where('project_id', '=', project.id).execute(),
      );
      yield json(
        `projects/${project.id}/automations.json`,
        await tx
          .selectFrom('automations')
          .selectAll()
          .where('project_id', '=', project.id)
          .execute(),
      );
    }
  }

  for await (const session of pages<{ id: string; project_id: string | null }>(tx, sessions)) {
    track(session.project_id);
    const directory = `sessions/${session.id}`;
    yield json(`${directory}/session.json`, session);
    let seq = 0;
    for (;;) {
      const events = await tx
        .selectFrom('session_events')
        .select(['seq', 'type', 'payload', 'created_at'])
        .where('session_id', '=', session.id)
        .where('seq', '>', seq)
        .orderBy('seq')
        .limit(PAGE)
        .execute();
      for (const event of events) yield json(`${directory}/events/${event.seq}.json`, event);
      if (events.length < PAGE) break;
      seq = events.at(-1)?.seq ?? seq;
    }
    for await (const prompt of pages(
      tx,
      sql`
      select id, command, status, created_at from runner_commands
      where session_id = ${session.id} and kind = 'session.prompt'
    `,
    ))
      yield json(`${directory}/prompts/${prompt.id}.json`, prompt);
    for await (const artifact of pages<{ id: string; size: number }>(
      tx,
      sql`
      select id, name, size, sha256, media_type, created_at from artifacts
      where session_id = ${session.id} and deleted_at is null and exists (
        select 1 from sessions s where s.id = ${session.id} and ${rawSessionAccess}
      )
    `,
    )) {
      yield json(`artifacts/${artifact.id}.json`, { ...artifact, sessionId: session.id });
      const contents = await blobs.open(artifactBlobKey(session.id, artifact.id));
      if (contents === null) throw new Error('Artifact bytes unavailable');
      yield { path: `artifacts/${artifact.id}.bin`, size: artifact.size, contents };
    }
  }

  for await (const comment of pages(
    tx,
    sql`
      select c.id, c.thread_id, t.artifact_id, a.session_id, c.body, c.created_at, c.edited_at
      from artifact_comments c
      join artifact_comment_threads t on t.id = c.thread_id
      join artifacts a on a.id = t.artifact_id
      join sessions on sessions.id = a.session_id
      left join projects p on p.id = sessions.project_id
      where c.author_id = ${userId} and c.body is not null and a.deleted_at is null
        and ${sessionMembership(userId)}
        and (${scope}::uuid is null or p.organization_id = ${scope})
    `,
  )) {
    yield json(`artifact-comments/${comment.id}.json`, comment);
  }

  for await (const publication of pages(
    tx,
    sql`
      select link.id, link.artifact_id, link.session_id, link.audience, link.version,
        link.created_at, link.published_at, link.expires_at, link.revoked_at, link.revoked_by,
        link.views, link.last_viewed_at
      from artifact_publications link
      join artifacts a on a.id = link.artifact_id
      join sessions on sessions.id = link.session_id
      left join projects p on p.id = sessions.project_id
      where link.publisher_user_id = ${userId} and a.deleted_at is null
        and ${sessionMembership(userId)}
        and (${scope}::uuid is null or p.organization_id = ${scope})
    `,
  )) {
    yield json(`artifact-publications/${publication.id}.json`, publication);
  }

  const owned = scope === null ? sql`owner_id = ${userId} or` : sql``;
  for await (const attachment of pages<{
    id: string;
    blob_owner_id: string;
    size: number;
  }>(
    tx,
    sql`
    select id, name, size, sha256, media_type, created_at, blob_owner_id from attachments
    where state = 'ready' and (${owned} exists (
      select 1 from session_attachments ref join (${sessions}) s on s.id = ref.session_id
      where ref.attachment_id = attachments.id and ${rawSessionAccess}
    ))
  `,
  )) {
    const { blob_owner_id: storageOwner, ...metadata } = attachment;
    yield json(`attachments/${attachment.id}.json`, metadata);
    const contents =
      (await blobs.open(attachmentBlobKey(storageOwner, attachment.id)).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
        return null;
      })) ?? (await blobs.open(attachmentBlobPrefix(storageOwner, attachment.id)));
    if (contents === null) throw new Error('Attachment bytes unavailable');
    yield { path: `attachments/${attachment.id}.bin`, size: attachment.size, contents };
  }

  const sessionTarget = sql`target_id in (select id::text from (${sessions}) s)`;
  const sessionActor = sql`actor_session_id in (select id from (${sessions}) s)`;
  const about =
    scope === null
      ? sql`(
      actor_user_id = ${userId} or (target_kind = 'user' and target_id = ${userId})
      or (target_kind = 'session' and ${sessionTarget}) or ${sessionActor}
    ) and (actor_session_id is null or ${sessionActor}) and case
      when target_kind = 'session' then ${sessionTarget}
      when target_kind = 'project' then exists (
        select 1 from projects p where p.id::text = target_id and ${projectMembership(userId, 'p')}
      )
      when target_kind = 'user' or actor_session_id is not null then true
      when organization_id is null then target_kind in (
        'instance', 'attachment', 'audit_log', 'agent_account',
        'source_control_connection', 'identity_provider', 'data_export'
      )
      else exists (
        select 1 from organization_members m
        where m.organization_id = audit_events.organization_id and m.user_id = ${userId}
      ) and not exists (
        select 1 from projects p
        where p.organization_id = audit_events.organization_id and not ${projectMembership(userId, 'p')}
      )
    end`
      : sql`organization_id = ${scope} or (target_kind = 'organization' and target_id = ${scope})`;
  const auditOrganizations = new Set<string>();
  for await (const event of pages<Selectable<AuditEventsTable>>(
    tx,
    sql`
    select * from audit_events where ${about}
  `,
    'bigint',
  )) {
    if (scope === null && event.target_kind === 'project') track(event.target_id);
    if (
      scope === null &&
      event.organization_id !== null &&
      event.actor_session_id === null &&
      !['user', 'session', 'project'].includes(event.target_kind)
    ) {
      auditOrganizations.add(event.organization_id);
    }
    const auditEvent = toAuditEvent(event);
    if (scope === null && event.actor_user_id !== userId) {
      auditEvent.actor = { kind: event.actor_kind === 'system' ? 'system' : 'anonymous' };
      auditEvent.ip = null;
      auditEvent.userAgent = null;
    }
    yield json(`audit/${event.id}.json`, auditEvent);
  }
  if (auditOrganizations.size > 0) {
    const projects = await tx
      .selectFrom('projects')
      .select('id')
      .where('organization_id', 'in', [...auditOrganizations])
      .execute();
    for (const { id } of projects) track(id);
  }

  const usage =
    scope === null
      ? sql`select r.* from usage_model_requests r join (${sessions}) s on s.id = r.session_id
      where r.user_id = ${userId}`
      : sql`select * from usage_model_requests where organization_id = ${scope}`;
  for await (const request of pages(tx, usage, 'bigint'))
    yield json(`usage/${request.id}.json`, request);

  for await (const comment of pages(
    tx,
    sql`
      select c.id, c.thread_id, t.session_id, c.body, c.created_at, c.edited_at
      from review_thread_comments c
      join review_threads t on t.id = c.thread_id
      join sessions on sessions.id = t.session_id
      left join projects p on p.id = sessions.project_id
      where c.author_id = ${userId} and c.body is not null
        and ${sessionMembership(userId)}
        and (${scope}::uuid is null or p.organization_id = ${scope})
    `,
  )) {
    yield json(`review-thread-comments/${comment.id}.json`, comment);
  }
}

/**
 * Builds a compressed archive into database chunks within the snapshot transaction.
 * @param tx - Repeatable read transaction publishing the export.
 * @param blobs - The configured blob store.
 * @param userId - Requesting account.
 * @param scope - Target organization or personal scope.
 * @param exportId - Archive job id.
 * @param signal - Job deadline and cancellation.
 * @returns Compressed byte count and the account archive's project dependencies.
 */
export async function buildDataArchive(
  tx: Tx,
  blobs: BlobStore,
  userId: string,
  scope: DataScope,
  exportId: string,
  signal: AbortSignal,
): Promise<{ bytes: number; projectIds: string[] | null }> {
  let total = 0;
  let seq = 0;
  const projectIds = new Set<string>();
  await pipeline(
    Readable.from(tar(entries(tx, blobs, userId, scope, projectIds))),
    createGzip(),
    async (source: AsyncIterable<Buffer>) => {
      let pending: Buffer[] = [];
      let size = 0;
      for await (const buffer of source) {
        signal.throwIfAborted();
        pending.push(buffer);
        size += buffer.length;
        if (size < CHUNK) continue;
        await tx
          .insertInto('data_export_chunks')
          .values({
            export_id: exportId,
            seq: seq++,
            bytes: Buffer.concat(pending, size),
          })
          .execute();
        total += size;
        pending = [];
        size = 0;
      }
      if (size > 0) {
        await tx
          .insertInto('data_export_chunks')
          .values({
            export_id: exportId,
            seq,
            bytes: Buffer.concat(pending, size),
          })
          .execute();
        total += size;
      }
    },
    { signal },
  );
  return { bytes: total, projectIds: scope === null ? [...projectIds] : null };
}
