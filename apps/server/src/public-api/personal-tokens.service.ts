import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  type CreatedPersonalToken,
  type CreatePersonalToken,
  MAX_PERSONAL_TOKEN_EXPIRY_DAYS,
  type Me,
  PERSONAL_TOKEN_PREFIX,
  type PersonalToken,
  type PersonalTokenScope,
} from '@app/protocol';
import { type Selectable, sql } from 'kysely';
import { consumeAuthAttempt } from '../auth/auth.service.js';
import { readMe } from '../organizations/organization-store.js';
import { clientAddressBucket } from '../common/client-address.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { DATABASE, type Db } from '../db/database.js';
import type { PersonalAccessTokensTable } from './public-api-tables.js';

const metadata = ['id', 'name', 'scopes', 'created_at', 'expires_at', 'last_used_at'] as const;
const tokenPattern = new RegExp(`^${PERSONAL_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);
const DAY_MS = 86_400_000;
const MAX_EXPIRY_MS = MAX_PERSONAL_TOKEN_EXPIRY_DAYS * DAY_MS;

type TokenMetadata = Pick<Selectable<PersonalAccessTokensTable>, (typeof metadata)[number]>;

function present(row: TokenMetadata): PersonalToken {
  return {
    id: row.id,
    name: row.name,
    scopes: row.scopes,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    lastUsedAt: row.last_used_at?.toISOString() ?? null,
  };
}

/** Owns personal access tokens and shared Bearer rate limits. */
@Injectable()
export class PersonalTokensService {
  constructor(@Inject(DATABASE) private readonly db: Db) {}

  /**
   * Creates a token for the caller and returns its plaintext once.
   * @param user - Token owner.
   * @param input - Name, scopes and expiry.
   * @returns The token and its metadata.
   */
  async create(user: Me, input: CreatePersonalToken): Promise<CreatedPersonalToken> {
    const now = Date.now();
    const expiry =
      'expiresInDays' in input
        ? new Date(now + input.expiresInDays * DAY_MS)
        : new Date(input.expiresAt);
    const lifetime = expiry.getTime() - now;
    if (lifetime <= 0 || lifetime > MAX_EXPIRY_MS) {
      throw new BadRequestException(
        `Expiry must be within the next ${MAX_PERSONAL_TOKEN_EXPIRY_DAYS} days`,
      );
    }
    const token = PERSONAL_TOKEN_PREFIX + randomToken();
    const row = await this.db.transaction().execute(async (tx) => {
      const account = await tx
        .selectFrom('users')
        .select('id')
        .where('id', '=', user.id)
        .where('disabled_at', 'is', null)
        .forShare()
        .executeTakeFirst();
      if (!account) throw new UnauthorizedException('Account is disabled');
      return tx
        .insertInto('personal_access_tokens')
        .values({
          id: randomUUID(),
          user_id: user.id,
          token_hash: hashToken(token),
          name: input.name,
          scopes: input.scopes,
          expires_at: expiry,
        })
        .returning(metadata)
        .executeTakeFirstOrThrow();
    });
    return { ...present(row), token };
  }

  /**
   * Lists the caller's tokens, including expired tokens.
   * @param user - Token owner.
   * @returns Safe token metadata, newest first.
   */
  async list(user: Me): Promise<PersonalToken[]> {
    const rows = await this.db
      .selectFrom('personal_access_tokens')
      .select(metadata)
      .where('user_id', '=', user.id)
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map(present);
  }

  /**
   * Permanently revokes one token.
   * @param user - Token owner.
   * @param id - Token id.
   * @throws NotFoundException if the caller has no token with this id.
   */
  async revoke(user: Me, id: string): Promise<void> {
    const deleted = await this.db
      .deleteFrom('personal_access_tokens')
      .where('user_id', '=', user.id)
      .where('id', '=', id)
      .returning('id')
      .executeTakeFirst();
    if (deleted === undefined) throw new NotFoundException('Token not found');
  }

  /**
   * Authorizes and charges a Bearer HTTP request, then records admitted usage.
   * @param token - Untrusted Bearer token.
   * @param scope - Scope of the target route.
   * @param peer - Direct peer address for rejected credentials.
   * @returns The authenticated user and id of the credential.
   */
  async authenticate(token: string, scope: PersonalTokenScope, peer: string) {
    const match = tokenPattern.test(token)
      ? await this.db
          .selectFrom('personal_access_tokens as pat')
          .select(['pat.id as tokenId', 'pat.scopes', 'pat.user_id'])
          .where('pat.token_hash', '=', hashToken(token))
          .where('pat.expires_at', '>', sql<Date>`statement_timestamp()`)
          .executeTakeFirst()
      : undefined;
    const message = 'Too many Bearer requests';
    if (match === undefined) {
      await consumeAuthAttempt(this.db, hashToken(`pat:peer:${clientAddressBucket(peer)}`), {
        limit: 30,
        message,
      });
      throw new UnauthorizedException('Invalid or expired personal access token');
    }
    await consumeAuthAttempt(this.db, hashToken(`pat:token:${match.tokenId}`), {
      limit: 120,
      message,
    });
    if (!match.scopes.includes(scope)) throw new ForbiddenException('Insufficient token scope');
    const used = await this.db
      .updateTable('personal_access_tokens')
      .set({ last_used_at: sql<Date>`greatest(last_used_at, statement_timestamp())` })
      .where('id', '=', match.tokenId)
      .where('expires_at', '>', sql<Date>`statement_timestamp()`)
      .returning('id')
      .executeTakeFirst();
    if (used === undefined)
      throw new UnauthorizedException('Invalid or expired personal access token');
    const user = await readMe(this.db, { userId: match.user_id });
    if (user === null) throw new UnauthorizedException('Invalid or expired personal access token');
    return { tokenId: match.tokenId, user };
  }

  /**
   * Rechecks an open stream without charging more requests or updating last use.
   * @param id - Credential used to open the stream.
   * @param userId - Authenticated user id.
   * @param scope - Scope checked when opening the stream.
   * @returns Whether the credential remains valid.
   */
  async isActive(id: string, userId: string, scope: PersonalTokenScope): Promise<boolean> {
    const row = await this.db
      .selectFrom('personal_access_tokens')
      .select('scopes')
      .where('id', '=', id)
      .where('user_id', '=', userId)
      .where('expires_at', '>', sql<Date>`statement_timestamp()`)
      .executeTakeFirst();
    return row?.scopes.includes(scope) === true;
  }
}
