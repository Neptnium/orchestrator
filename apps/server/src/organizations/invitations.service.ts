import { randomUUID } from 'node:crypto';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  DEFAULT_INVITATION_TTL_HOURS,
  invitationUrl,
  MAX_LISTED_INVITATIONS,
  MAX_PENDING_INVITATIONS,
  RegisterWithInvitationRequestSchema,
  mayChangeRole,
  mayRevokeInvitation,
  type CreateInvitationRequest,
  type CreatedInvitation,
  type Invitation,
  type InvitationPreview,
  type InvitationStatus,
  type Me,
} from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { AuthService, type LoginResult } from '../auth/auth.service.js';
import { hashPassword } from '../auth/password.js';
import { newPasswordProblem } from '../auth/password-reset.js';
import { parseInput } from '../common/validation.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { DATABASE, type Db, type DbOrTx, type Tx } from '../db/database.js';
import type { OrganizationInvitationsTable } from '../db/schema.js';
import {
  organizationActor,
  organizationError,
  requireAction,
  resourceId,
} from './organization-access.js';
import { readMe } from './organization-store.js';
import { lockOrganization } from './organizations.service.js';

type InvitationRow = Selectable<OrganizationInvitationsTable> & {
  status: InvitationStatus;
  inviter: string | null;
};
const clock = sql<Date>`statement_timestamp()`;
const status = sql<InvitationStatus>`case
  when revoked_at is not null then 'revoked'
  when accepted_at is not null then 'accepted'
  when expires_at <= statement_timestamp() then 'expired'
  else 'pending' end`.as('status');

/** Persists invitations and atomically exchanges their one-time tokens for memberships. */
@Injectable()
export class InvitationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(AuthService) private readonly auth: AuthService,
  ) {}

  /**
   * Lists the most recent invitations, with their status by the database clock.
   *
   * @param id - Authorized organization id.
   * @returns Recent invitations without token material.
   */
  async list(id: string): Promise<Invitation[]> {
    return (
      await invitations(this.db)
        .where('organization_id', '=', id)
        .orderBy('organization_invitations.created_at', 'desc')
        .orderBy('organization_invitations.id', 'desc')
        .limit(MAX_LISTED_INVITATIONS)
        .execute()
    ).map(toInvitation);
  }

  /**
   * Issues a new token and, if permitted, replaces the pending invitation to that address.
   *
   * @param user - Authenticated caller.
   * @param id - Organization sending the invitation.
   * @param input - Invited email, role and expiry.
   * @param origin - Browser-facing origin of the share link.
   * @returns The invitation with its one-time token and link.
   * @throws HttpException when the invitation cannot be issued.
   */
  async create(
    user: Me,
    id: string,
    input: CreateInvitationRequest,
    origin: string,
  ): Promise<CreatedInvitation> {
    const { email, role, expiresInHours = DEFAULT_INVITATION_TTL_HOURS } = input;
    const token = randomToken();
    const url = invitationUrl(origin, token);
    return this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, id);
      const actor = await organizationActor(tx, id, user);
      requireAction(actor, 'invitations.manage');
      if (!mayChangeRole(actor, null, role)) throw organizationError('role_required', 'owner');
      const account = await tx
        .selectFrom('users')
        .select('id')
        .where('email', '=', email)
        .executeTakeFirst();
      if (account !== undefined) await ensureNotMember(tx, id, account.id);
      const pending = await tx
        .selectFrom('organization_invitations')
        .select(['id', 'email', 'role'])
        .where('organization_id', '=', id)
        .where('accepted_at', 'is', null)
        .where('revoked_at', 'is', null)
        .where('expires_at', '>', clock)
        .limit(MAX_PENDING_INVITATIONS + 1)
        .execute();
      const old = pending.find((row) => row.email === email);
      if (old !== undefined) {
        if (!mayRevokeInvitation(actor, old.role))
          throw organizationError('role_required', 'owner');
        await tx
          .updateTable('organization_invitations')
          .set({ revoked_at: clock })
          .where('id', '=', old.id)
          .execute();
      } else if (pending.length >= MAX_PENDING_INVITATIONS) {
        throw organizationError('limit_reached');
      }
      const row = await tx
        .insertInto('organization_invitations')
        .values({
          id: randomUUID(),
          organization_id: id,
          email,
          role,
          token_hash: hashToken(token),
          invited_by: user.id,
          expires_at: sql<Date>`statement_timestamp() + ${expiresInHours} * interval '1 hour'`,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return { ...toInvitation({ ...row, inviter: user.email, status: 'pending' }), token, url };
    });
  }

  /**
   * Revokes a pending invitation. A repeated revocation succeeds.
   *
   * @param user - Authenticated caller.
   * @param id - Organization holding the invitation.
   * @param invitationId - Invitation to revoke.
   * @throws HttpException when revocation is refused.
   */
  async revoke(user: Me, id: string, invitationId: string): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      await lockOrganization(tx, id);
      const actor = await organizationActor(tx, id, user);
      requireAction(actor, 'invitations.manage');
      const row = await invitations(tx)
        .where('organization_id', '=', id)
        .where('organization_invitations.id', '=', resourceId(invitationId))
        .forUpdate('organization_invitations')
        .executeTakeFirst();
      if (row === undefined) throw organizationError('not_found');
      if (row.status === 'revoked') return;
      assertPending(row);
      if (!mayRevokeInvitation(actor, row.role)) throw organizationError('role_required', 'owner');
      await tx
        .updateTable('organization_invitations')
        .set({ revoked_at: clock })
        .where('id', '=', row.id)
        .execute();
    });
  }

  /**
   * Previews a still-pending invitation for its token holder.
   *
   * @param token - Opaque invitation token.
   * @returns What the invited account can preview.
   * @throws HttpException when the token is unknown or no longer pending.
   */
  async preview(token: string): Promise<InvitationPreview> {
    const row = await this.byToken(this.db, token);
    const org = await this.db
      .selectFrom('organizations')
      .select(['name', 'slug'])
      .where('id', '=', row.organization_id)
      .executeTakeFirst();
    if (org === undefined) throw organizationError('invitation_not_found');
    const account = await this.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', row.email)
      .executeTakeFirst();
    return {
      organizationName: org.name,
      organizationSlug: org.slug,
      email: row.email,
      role: row.role,
      expiresAt: row.expires_at.toISOString(),
      accountExists: account !== undefined,
    };
  }

  /**
   * Accepts a still-pending invitation for the authenticated account with its invited email.
   *
   * @param user - Authenticated invitee.
   * @param token - Opaque invitation token.
   * @returns The account with its new current membership.
   * @throws HttpException when acceptance is refused.
   */
  async accept(user: Me, token: string): Promise<Me> {
    return this.db.transaction().execute(async (tx) => {
      const row = await this.lockToken(tx, token);
      if (row.email !== user.email) throw organizationError('invitation_email_mismatch');
      await ensureNotMember(tx, row.organization_id, user.id);
      await join(tx, row, user.id);
      const updated = await readMe(tx, { userId: user.id });
      if (updated === null) throw organizationError('not_found');
      return updated;
    });
  }

  /**
   * Registers a new account and logs it in, in the same transaction as accepting the invitation.
   *
   * @param token - Opaque invitation token.
   * @param input - Registration body with the invited account’s password.
   * @returns The newly registered account and login session.
   * @throws HttpException when registration or acceptance is refused.
   */
  async register(token: string, input: unknown): Promise<LoginResult> {
    const pending = await this.byToken(this.db, token);
    const existing = await this.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', pending.email)
      .executeTakeFirst();
    if (existing !== undefined) throw organizationError('account_exists');
    const { password } = parseInput(RegisterWithInvitationRequestSchema, input);
    const problem = newPasswordProblem(password);
    if (problem !== null) throw new BadRequestException(problem);
    const passwordHash = await hashPassword(password);
    return this.db.transaction().execute(async (tx) => {
      const row = await this.lockToken(tx, token);
      const userId = randomUUID();
      const inserted = await tx
        .insertInto('users')
        .values({ id: userId, email: row.email, password_hash: passwordHash })
        .onConflict((conflict) => conflict.column('email').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (inserted === undefined) throw organizationError('account_exists');
      await join(tx, row, userId);
      return this.auth.openSession(tx, userId);
    });
  }

  private async byToken(db: DbOrTx, token: string): Promise<InvitationRow> {
    const row = await invitations(db).where('token_hash', '=', hashToken(token)).executeTakeFirst();
    if (row === undefined) throw organizationError('invitation_not_found');
    assertPending(row);
    return row;
  }

  private async lockToken(tx: Tx, token: string): Promise<InvitationRow> {
    const hash = hashToken(token);
    const organization = await tx
      .selectFrom('organization_invitations')
      .select('organization_id')
      .where('token_hash', '=', hash)
      .executeTakeFirst();
    if (organization === undefined) throw organizationError('invitation_not_found');
    const locked = await tx
      .selectFrom('organizations')
      .select('id')
      .where('id', '=', organization.organization_id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (locked === undefined) throw organizationError('invitation_not_found');
    const row = await invitations(tx)
      .where('token_hash', '=', hash)
      .forUpdate('organization_invitations')
      .executeTakeFirst();
    if (row === undefined) throw organizationError('invitation_not_found');
    assertPending(row);
    return row;
  }
}

function invitations(db: DbOrTx) {
  return db
    .selectFrom('organization_invitations')
    .leftJoin('users', 'users.id', 'organization_invitations.invited_by')
    .selectAll('organization_invitations')
    .select(['users.email as inviter', status]);
}

function assertPending(row: InvitationRow): void {
  if (row.status === 'revoked') throw organizationError('invitation_revoked');
  if (row.status === 'accepted') throw organizationError('invitation_used');
  if (row.status === 'expired') throw organizationError('invitation_expired');
}

function toInvitation(row: InvitationRow): Invitation {
  return {
    id: row.id,
    organizationId: row.organization_id,
    email: row.email,
    role: row.role,
    status: row.status,
    invitedBy: row.inviter,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    acceptedAt: row.accepted_at?.toISOString() ?? null,
    revokedAt: row.revoked_at?.toISOString() ?? null,
  };
}

async function ensureNotMember(tx: Tx, organizationId: string, userId: string): Promise<void> {
  const member = await tx
    .selectFrom('organization_members')
    .select('role')
    .where('organization_id', '=', organizationId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (member !== undefined) throw organizationError('already_member');
}

async function join(tx: Tx, row: InvitationRow, userId: string): Promise<void> {
  await tx
    .insertInto('organization_members')
    .values({
      organization_id: row.organization_id,
      user_id: userId,
      role: row.role,
    })
    .execute();
  await tx
    .updateTable('users')
    .set({ current_organization_id: row.organization_id })
    .where('id', '=', userId)
    .execute();
  await tx
    .updateTable('organization_invitations')
    .set({ accepted_at: clock, accepted_by: userId })
    .where('id', '=', row.id)
    .execute();
}
