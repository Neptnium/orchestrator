import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED,
  ArtifactPublicationTokenSchema,
  artifactBlobKey,
  type ArtifactPublication,
  type ArtifactPublicationList,
  type ArtifactPublicationSecret,
  type CreateArtifactPublicationSchema,
  type Me,
  type PublishedArtifact,
  type UpdateArtifactPublicationSchema,
} from '@app/protocol';
import { sql } from 'kysely';
import type { z } from 'zod';
import { consumeAuthAttempt } from '../auth/auth.service.js';
import { BLOB_STORE, type BlobStore } from '../blob/blob-store.js';
import { apiError } from '../common/api-error.js';
import { clientAddressBucket } from '../common/client-address.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { allowsAnonymousArtifactLinks } from '../organizations/policy-checks.js';
import { sessionMembership, sessionWriteAccess } from '../organizations/resource-membership.js';

const PUBLICATION_REQUESTS_PER_MINUTE = 60;

function notFound() {
  return apiError(404, 'Artifact publication not found', { code: 'not_found' });
}

function publicationRecords(db: DbOrTx) {
  return db
    .selectFrom('artifact_publications as publication')
    .innerJoin('artifacts as artifact', (join) =>
      join
        .onRef('artifact.id', '=', 'publication.artifact_id')
        .onRef('artifact.session_id', '=', 'publication.session_id'),
    )
    .innerJoin('sessions', 'sessions.id', 'publication.session_id')
    .leftJoin('projects', 'projects.id', 'sessions.project_id')
    .leftJoin('users as publisher', 'publisher.id', 'publication.publisher_user_id')
    .where('artifact.deleted_at', 'is', null)
    .where((eb) =>
      eb.or([eb('sessions.project_id', 'is', null), eb('projects.id', 'is not', null)]),
    )
    .select([
      'publication.id',
      'publication.artifact_id',
      'publication.session_id',
      'publication.publisher_user_id',
      'publication.audience',
      'publication.expires_at',
      'publication.revoked_at',
      'publication.revoked_by',
      'publication.created_at',
      'publication.published_at',
      'publication.version',
      'publication.views',
      'publication.last_viewed_at',
      'artifact.name',
      'artifact.size',
      'artifact.media_type',
      'artifact.created_at as artifact_created_at',
      'projects.organization_id',
      'sessions.project_id',
      'sessions.agent_account_organization_id as personal_organization_id',
      'publisher.display_name as publisher_name',
    ])
    .select(
      sql<string | null>`(
      select newer.id from artifacts newer
      where newer.session_id = artifact.session_id and newer.name = artifact.name
        and newer.deleted_at is null and (newer.created_at, newer.id) > (artifact.created_at, artifact.id)
      order by newer.created_at desc, newer.id desc limit 1
    )`.as('newer_artifact_id'),
    );
}

type PublicationRow = Awaited<
  ReturnType<ReturnType<typeof publicationRecords>['executeTakeFirstOrThrow']>
>;

function publicMetadata(row: PublicationRow): PublishedArtifact {
  return {
    name: row.name,
    mediaType: row.media_type,
    size: row.size,
    version: row.version,
    publishedAt: row.published_at.toISOString(),
    publisherName:
      row.publisher_name ?? (row.publisher_user_id === null ? 'Former member' : 'Member'),
  };
}

function managementMetadata(row: PublicationRow): ArtifactPublication {
  return {
    ...publicMetadata(row),
    id: row.id,
    artifactId: row.artifact_id,
    sessionId: row.session_id,
    publisherId: row.publisher_user_id,
    audience: row.audience,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
    revokedBy: row.revoked_by,
    newerArtifactId: row.newer_artifact_id,
    views: row.views,
    lastViewedAt: row.last_viewed_at?.toISOString() ?? null,
  };
}

/**
 * Tells whether an update reaches more viewers or for longer than the saved
 * link: a broader audience, a later or removed expiry, or another snapshot.
 * @param row - Saved publication.
 * @param input - Requested changes.
 * @returns True when the change needs the publisher's download access.
 */
function widensAccess(
  row: PublicationRow,
  input: z.output<typeof UpdateArtifactPublicationSchema>,
): boolean {
  if (input.artifactId !== undefined) return true;
  if (input.audience === 'anyone' && row.audience !== 'anyone') return true;
  if (input.expiresAt === undefined || row.expires_at === null) return false;
  return input.expiresAt === null || Date.parse(input.expiresAt) > row.expires_at.getTime();
}

/**
 * Organization whose members an `organization` link admits: the project's
 * organization, or for a personal session the organization it started in.
 * @param row - Session scope columns.
 * @returns The organization id, or null when a personal session stored none.
 */
function audienceOrganization(row: {
  organization_id: string | null;
  project_id: string | null;
  personal_organization_id: string | null;
}): string | null {
  return row.project_id === null ? row.personal_organization_id : row.organization_id;
}

function futureExpiry(value: string | null) {
  if (value !== null && Date.parse(value) <= Date.now()) {
    throw new BadRequestException('Publication expiry must be in the future');
  }
  return value;
}

/** Manages revocable artifact snapshots and admits read-only bearer requests. */
@Injectable()
export class ArtifactPublicationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(BLOB_STORE) private readonly blobs: BlobStore,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
  ) {}

  /**
   * Lists links in a session the caller can read and download.
   * @param actor - Authenticated account.
   * @param sessionId - Producing session id.
   * @returns Management rows and the caller's scope.
   */
  async list(actor: Me, sessionId: string): Promise<ArtifactPublicationList> {
    const scope = await this.session(this.db, actor, sessionId);
    const [rows, layers] = await Promise.all([
      publicationRecords(this.db)
        .where('publication.session_id', '=', sessionId)
        .orderBy('publication.created_at', 'desc')
        .orderBy('publication.id', 'desc')
        .execute(),
      this.policies.layers(this.db, scope.organization_id),
    ]);
    return {
      publications: rows.map(managementMetadata),
      canRevokeAny: scope.can_manage,
      allowAnonymous: allowsAnonymousArtifactLinks(layers),
    };
  }

  /**
   * Publishes one existing artifact and issues a bearer credential.
   * @param tx - Transaction shared with the audit record.
   * @param actor - Publisher.
   * @param sessionId - Producing session id.
   * @param input - Artifact and audience settings.
   * @returns Publication and one-time credential.
   */
  async create(
    tx: Tx,
    actor: Me,
    sessionId: string,
    input: z.output<typeof CreateArtifactPublicationSchema>,
  ): Promise<ArtifactPublicationSecret> {
    const scope = await this.session(tx, actor, sessionId);
    const artifact = await this.artifact(tx, sessionId, input.artifactId);
    if (input.audience === 'anyone') await this.requireAnonymous(tx, scope.organization_id);
    else await this.requireAudienceOrganization(tx, scope);
    const token = randomToken();
    const { id } = await tx
      .insertInto('artifact_publications')
      .values({
        artifact_id: artifact.id,
        session_id: sessionId,
        publisher_user_id: actor.id,
        audience: input.audience,
        expires_at: futureExpiry(input.expiresAt),
        token_hash: hashToken(token),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { publication: await this.metadata(tx, id), token };
  }

  /**
   * Updates settings and optionally advances the same link to a newer snapshot.
   * @param tx - Transaction shared with the audit record.
   * @param actor - Publisher.
   * @param sessionId - Producing session id.
   * @param id - Publication id.
   * @param input - Requested audience, expiry or replacement artifact.
   * @param requireDownload - Throws when the publisher has lost artifact
   *   download access (checked before the transaction, so it runs no query
   *   while the lock is held); called before any change that widens the
   *   audience, extends the expiry or replaces the snapshot. Narrowing skips it.
   * @returns Updated management metadata.
   * @throws HttpException when `requireDownload` refuses a widening change.
   */
  async update(
    tx: Tx,
    actor: Me,
    sessionId: string,
    id: string,
    input: z.output<typeof UpdateArtifactPublicationSchema>,
    requireDownload: () => void,
  ): Promise<ArtifactPublication> {
    const scope = await this.session(tx, actor, sessionId);
    const next =
      input.artifactId === undefined
        ? undefined
        : await this.artifact(tx, sessionId, input.artifactId);
    const row = await this.lockPublication(tx, sessionId, id);
    this.requirePublisher(row, actor);
    if (widensAccess(row, input)) requireDownload();
    if (input.audience === 'anyone' && row.audience !== 'anyone') {
      await this.requireAnonymous(tx, scope.organization_id);
    }
    if (input.audience === 'organization' && row.audience !== 'organization') {
      await this.requireAudienceOrganization(tx, scope);
    }
    if (next !== undefined) {
      if (next.name !== row.name) {
        throw new BadRequestException('Choose a newer artifact with the same name');
      }
      const newer = await tx
        .selectFrom('artifacts')
        .select(
          sql<boolean>`(created_at, id) > (
          select created_at, id from artifacts where id = ${row.artifact_id}
        )`.as('newer'),
        )
        .where('id', '=', next.id)
        .executeTakeFirstOrThrow();
      if (!newer.newer) throw new BadRequestException('Choose a newer artifact with the same name');
    }
    await tx
      .updateTable('artifact_publications')
      .set({
        ...(input.audience === undefined ? {} : { audience: input.audience }),
        ...(input.expiresAt === undefined ? {} : { expires_at: futureExpiry(input.expiresAt) }),
        ...(next === undefined
          ? {}
          : {
              artifact_id: next.id,
              version: row.version + 1,
              published_at: sql<Date>`statement_timestamp()`,
            }),
      })
      .where('id', '=', id)
      .execute();
    return this.metadata(tx, id);
  }

  /**
   * Replaces the bearer while preserving the publication and version.
   * @param tx - Transaction shared with the audit record.
   * @param actor - Publisher.
   * @param sessionId - Producing session id.
   * @param id - Publication id.
   * @returns Publication and one-time replacement credential.
   */
  async rotate(
    tx: Tx,
    actor: Me,
    sessionId: string,
    id: string,
  ): Promise<ArtifactPublicationSecret> {
    await this.session(tx, actor, sessionId);
    const row = await this.lockPublication(tx, sessionId, id);
    this.requirePublisher(row, actor);
    const token = randomToken();
    await tx
      .updateTable('artifact_publications')
      .set({ token_hash: hashToken(token) })
      .where('id', '=', id)
      .execute();
    return { publication: managementMetadata(row), token };
  }

  /**
   * Revokes access for a publisher or session manager.
   * @param tx - Transaction shared with the audit record.
   * @param actor - Authenticated account.
   * @param sessionId - Producing session id.
   * @param id - Publication id.
   * @returns Revoked metadata, or null if already revoked.
   */
  async revoke(
    tx: Tx,
    actor: Me,
    sessionId: string,
    id: string,
  ): Promise<ArtifactPublication | null> {
    const scope = await this.session(tx, actor, sessionId);
    const row = await this.lockPublication(tx, sessionId, id);
    if (row.publisher_user_id !== actor.id && !scope.can_manage) {
      throw apiError(403, 'Only the publisher or a session manager can revoke this link', {
        code: 'publication_revoke_forbidden',
      });
    }
    if (row.revoked_at !== null) return null;
    await tx
      .updateTable('artifact_publications')
      .set({ revoked_at: sql<Date>`statement_timestamp()`, revoked_by: actor.id })
      .where('id', '=', id)
      .execute();
    return this.metadata(tx, id);
  }

  /**
   * Returns snapshot metadata and counts each successful metadata request once.
   * @param token - Untrusted bearer credential.
   * @param address - Resolved client address.
   * @param viewer - Resolves the session cookie for restricted links.
   * @param countView - Counts GET requests while leaving HEAD read-only.
   * @returns Public snapshot metadata.
   */
  async view(
    token: string | undefined,
    address: string,
    viewer: () => Promise<Me | null>,
    countView: boolean,
  ): Promise<PublishedArtifact> {
    return publicMetadata(await this.admit(token, address, viewer, countView));
  }

  /**
   * Opens snapshot content without counting a second view.
   * @param token - Untrusted bearer credential.
   * @param address - Resolved client address.
   * @param viewer - Resolves the session cookie for restricted links.
   * @returns Public metadata and its stream.
   */
  async content(token: string | undefined, address: string, viewer: () => Promise<Me | null>) {
    const row = await this.admit(token, address, viewer, false);
    const stream = await this.blobs.open(artifactBlobKey(row.session_id, row.artifact_id));
    if (stream === null) throw notFound();
    return { metadata: publicMetadata(row), stream };
  }

  private async admit(
    token: string | undefined,
    address: string,
    viewer: () => Promise<Me | null>,
    countView: boolean,
  ) {
    await consumeAuthAttempt(
      this.db,
      hashToken(`publication:peer:${clientAddressBucket(address)}`),
      {
        limit: PUBLICATION_REQUESTS_PER_MINUTE,
        message: 'Too many artifact publication requests',
      },
    );
    const parsed = ArtifactPublicationTokenSchema.safeParse(token);
    if (!parsed.success) throw notFound();

    const account = await viewer();
    return this.db.transaction().execute(async (tx) => {
      const row = await publicationRecords(tx)
        .where('publication.token_hash', '=', hashToken(parsed.data))
        .where('publication.revoked_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb('publication.expires_at', 'is', null),
            eb('publication.expires_at', '>', sql<Date>`statement_timestamp()`),
          ]),
        )
        .$call((query) =>
          countView ? query.forUpdate('publication') : query.forShare('publication'),
        )
        .executeTakeFirst();
      if (row === undefined) throw notFound();
      if (row.audience === 'anyone') {
        const layers = await this.policies.layers(tx, row.organization_id).catch(() => null);
        if (layers === null || !allowsAnonymousArtifactLinks(layers)) throw notFound();
      } else {
        if (account === null) {
          throw apiError(401, 'Sign in to open this artifact', {
            code: ARTIFACT_PUBLICATION_SIGN_IN_REQUIRED,
          });
        }
        // A personal session without a stored organization admits no one.
        const organizationId = audienceOrganization(row);
        if (organizationId === null) throw notFound();
        const member = await tx
          .selectFrom('organization_members')
          .select('user_id')
          .where('organization_id', '=', organizationId)
          .where('user_id', '=', account.id)
          .executeTakeFirst();
        if (member === undefined) throw notFound();
      }
      if (countView) {
        await tx
          .updateTable('artifact_publications')
          .set({ views: sql<number>`views + 1`, last_viewed_at: sql<Date>`statement_timestamp()` })
          .where('id', '=', row.id)
          .execute();
      }
      return row;
    });
  }

  private async session(db: DbOrTx, actor: Me, sessionId: string) {
    const scope = await db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'projects.organization_id',
        'sessions.project_id',
        'sessions.agent_account_organization_id as personal_organization_id',
      ])
      .select(sessionWriteAccess(actor.id).as('can_manage'))
      .where('sessions.id', '=', sessionId)
      .where(sessionMembership(actor.id))
      .executeTakeFirst();
    if (scope === undefined) throw notFound();
    return scope;
  }

  private async artifact(db: Tx, sessionId: string, id: string) {
    const artifact = await db
      .selectFrom('artifacts')
      .select(['id', 'name'])
      .where('id', '=', id)
      .where('session_id', '=', sessionId)
      .where('deleted_at', 'is', null)
      .forShare()
      .executeTakeFirst();
    if (artifact === undefined) throw notFound();
    return artifact;
  }

  private async lockPublication(tx: Tx, sessionId: string, id: string) {
    const row = await publicationRecords(tx)
      .where('publication.id', '=', id)
      .where('publication.session_id', '=', sessionId)
      .forUpdate('publication')
      .executeTakeFirst();
    if (row === undefined) throw notFound();
    return row;
  }

  private async metadata(db: DbOrTx, id: string): Promise<ArtifactPublication> {
    return managementMetadata(
      await publicationRecords(db).where('publication.id', '=', id).executeTakeFirstOrThrow(),
    );
  }

  private requirePublisher(row: PublicationRow, actor: Me) {
    if (row.publisher_user_id !== actor.id) {
      throw apiError(403, 'Only the publisher can change this link', {
        code: 'publication_publisher_required',
      });
    }
    if (row.revoked_at !== null) throw notFound();
  }

  private async requireAudienceOrganization(
    db: Tx,
    scope: {
      organization_id: string | null;
      project_id: string | null;
      personal_organization_id: string | null;
    },
  ) {
    const organizationId = audienceOrganization(scope);
    const organization =
      organizationId === null
        ? undefined
        : await db
            .selectFrom('organizations')
            .select('id')
            .where('id', '=', organizationId)
            .executeTakeFirst();
    if (organization === undefined) {
      throw apiError(400, 'This personal session has no organization: choose another audience', {
        code: 'publication_organization_unavailable',
      });
    }
  }

  private async requireAnonymous(db: Tx, organizationId: string | null) {
    const layers = await this.policies.layers(db, organizationId, true);
    if (!allowsAnonymousArtifactLinks(layers)) {
      throw apiError(403, 'Anonymous artifact links are disabled by policy', {
        code: 'anonymous_artifact_links_disabled',
      });
    }
  }
}
