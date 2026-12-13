import { BlockList, isIP } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import {
  type AgentDriverId,
  AgentDriverIdSchema,
  MODEL_GATEWAY_TOKEN_PREFIX,
  type ModelGatewayApi,
  ModelGatewayTokenSchema,
  TERMINAL_SESSION_STATUSES,
} from '@app/protocol';
import { sql } from 'kysely';
import { hashToken, randomToken } from '../common/crypto.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db, type DbOrTx } from '../db/database.js';
import { RUNNER_STATUSES } from '../sandboxes/runner-tokens.js';

/** What a gateway token is issued for. */
export interface ModelGatewayTokenSubject {
  /** Session whose agent gets it. */
  sessionId: string;
  /** The vendor API it opens. */
  api: ModelGatewayApi;
  /** The session's sandbox. */
  sandboxId: string;
  /** The sandbox's generation, from the runner token that asked. */
  generation: number;
  /** Address of the runner that asked (checked against its sandbox's). */
  peerAddress: string;
}

/** What a valid gateway token allows: one session's requests to one API, on its owner's key. */
export interface ModelGatewayAccess {
  /** SHA-256 (hex) of the token, to check it again while a request runs. */
  tokenHash: string;
  /** The token's session. */
  sessionId: string;
  /** The session's owner, whose API key the request uses. */
  userId: string;
  /** The session's driver, which says whose key (`AgentCredentialProvider.apiKeyFor`). */
  driver: AgentDriverId;
  /** The vendor API. */
  api: ModelGatewayApi;
  /** The session's sandbox. */
  sandboxId: string;
}

/**
 * The tokens of the model gateway: issued to a session's agent, checked at
 * each request, re-checked while one runs.
 *
 * @remarks
 * docs/protocol.md, "Model gateway". Only the SHA-256 of a token is stored
 * (`model_gateway_tokens`). A token holds while every one of these holds,
 * read from Postgres at each use: it is the newest of its session (issuing
 * one revokes the others); its session is attached to the sandbox it was
 * issued for, neither ended nor stopping, without a detach queued; that
 * sandbox is at the token's generation and accepts runners (its stop, crash,
 * failure or new provisioning moves the generation on); the request comes
 * from the address its runner asked from; and it was used within
 * `ORCH_MODEL_GATEWAY_TOKEN_IDLE_SECONDS`.
 */
@Injectable()
export class ModelGatewayTokensService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Issues a token for a session's agent and revokes the session's older ones.
   *
   * @remarks
   * The value is registered with the redactor before it is returned, until
   * a day after its first expiry (`ServerSecrets.addExpiring`; the `mgw_`
   * format covers it after that, as after a restart). The
   * session's row is locked while the older tokens are revoked and the new
   * one stored, so overlapping issuances leave one live token.
   *
   * @param subject - Session, API, sandbox, generation and runner address.
   * @returns The token, to hand to the agent process only.
   * @throws Error when the database fails.
   */
  async issue(subject: ModelGatewayTokenSubject): Promise<string> {
    const token = `${MODEL_GATEWAY_TOKEN_PREFIX}${randomToken()}`;
    // Bounded: a long-running server issues one per agent start. Past it, the
    // `mgw_` format still catches the token.
    secrets.addExpiring(
      token,
      new Date(Date.now() + this.config.modelGateway.tokenIdleSeconds * 1000),
    );
    const tokenHash = hashToken(token);
    await this.db.transaction().execute(async (tx) => {
      // Serializes the issuances of one session: each one then sees, and
      // revokes, the token of the one before. Lifecycle transactions lock the
      // sandbox (`FOR NO KEY UPDATE`) before its sessions; the inserts below
      // only take `KEY SHARE` on the sandbox, which never waits for them.
      await tx
        .selectFrom('sessions')
        .select('id')
        .where('id', '=', subject.sessionId)
        .forNoKeyUpdate()
        .execute();
      await tx
        .updateTable('model_gateway_tokens')
        .set({ revoked_at: sql<Date>`now()` })
        .where('session_id', '=', subject.sessionId)
        .where('revoked_at', 'is', null)
        .execute();
      await tx
        .insertInto('model_gateway_tokens')
        .values({
          token_hash: tokenHash,
          session_id: subject.sessionId,
          api: subject.api,
          sandbox_id: subject.sandboxId,
          generation: subject.generation,
          peer_address: subject.peerAddress,
          expires_at: sql<Date>`now() + make_interval(secs => ${this.config.modelGateway.tokenIdleSeconds})`,
        })
        .execute();
    });
    return token;
  }

  /**
   * Checks a token presented to the gateway, and pushes its expiry back.
   *
   * @param token - The bearer token of the request.
   * @param api - The API of the route asked.
   * @param remoteAddress - The request's direct socket peer.
   * @returns What the token allows, or null when it does not hold (one
   *   answer for every reason).
   * @throws Error when the database fails.
   */
  async authorize(
    token: string,
    api: ModelGatewayApi,
    remoteAddress: string | undefined,
  ): Promise<ModelGatewayAccess | null> {
    if (!ModelGatewayTokenSchema.safeParse(token).success || remoteAddress === undefined) {
      return null;
    }
    const tokenHash = hashToken(token);
    const row = await validTokens(this.db, [tokenHash])
      .select(['t.peer_address', 's.owner_id', 's.driver', 't.session_id', 't.api', 't.sandbox_id'])
      .executeTakeFirst();
    if (row?.api !== api || !samePeer(row.peer_address, remoteAddress)) return null;
    const driver = AgentDriverIdSchema.safeParse(row.driver);
    if (!driver.success) return null;
    // At every request: the token expires the idle time after its last use.
    await this.db
      .updateTable('model_gateway_tokens')
      .set({
        last_used_at: sql<Date>`now()`,
        expires_at: sql<Date>`now() + make_interval(secs => ${this.config.modelGateway.tokenIdleSeconds})`,
      })
      .where('token_hash', '=', tokenHash)
      .execute();
    return {
      tokenHash,
      sessionId: row.session_id,
      userId: row.owner_id,
      driver: driver.data,
      api: row.api,
      sandboxId: row.sandbox_id,
    };
  }

  /**
   * Tells which tokens still hold, for the requests running with them.
   *
   * @param tokenHashes - Hashes of the tokens of running requests.
   * @returns The hashes that still hold (the address was checked at the start).
   * @throws Error when the database fails.
   */
  async stillValid(tokenHashes: readonly string[]): Promise<Set<string>> {
    if (tokenHashes.length === 0) return new Set();
    const rows = await validTokens(this.db, tokenHashes).select('t.token_hash').execute();
    return new Set(rows.map((row) => row.token_hash));
  }

  /**
   * Deletes the tokens that no longer hold.
   *
   * @returns How many were deleted.
   * @throws Error when the database fails.
   */
  async prune(): Promise<number> {
    const result = await sql`
      delete from model_gateway_tokens t
      where t.revoked_at is not null
        or t.expires_at <= now()
        or not exists (
          select 1 from sessions s
          join sandboxes b on b.id = s.sandbox_id
          where s.id = t.session_id and s.sandbox_id = t.sandbox_id
            and b.generation = t.generation
            and s.status not in (${sql.join(TERMINAL_SESSION_STATUSES)})
        )`.execute(this.db);
    return Number(result.numAffectedRows ?? 0n);
  }
}

/**
 * Selects the tokens among some hashes that hold, with their session and
 * sandbox (`t`, `s`, `b`), every condition but the address.
 *
 * @param db - Connection or transaction.
 * @param tokenHashes - Hashes to check, at least one.
 * @returns The query, to add the columns to.
 */
function validTokens(db: DbOrTx, tokenHashes: readonly string[]) {
  return db
    .selectFrom('model_gateway_tokens as t')
    .innerJoin('sessions as s', (join) =>
      join.onRef('s.id', '=', 't.session_id').onRef('s.sandbox_id', '=', 't.sandbox_id'),
    )
    .innerJoin('sandboxes as b', (join) =>
      join.onRef('b.id', '=', 't.sandbox_id').onRef('b.generation', '=', 't.generation'),
    )
    .where('t.token_hash', 'in', tokenHashes)
    .where('t.revoked_at', 'is', null)
    .where(sql<boolean>`t.expires_at > now()`)
    .where('s.status', 'not in', [...TERMINAL_SESSION_STATUSES, 'stopping'])
    .where('b.status', 'in', RUNNER_STATUSES)
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('runner_commands as c')
            .select('c.id')
            .whereRef('c.session_id', '=', 's.id')
            .where('c.kind', '=', 'session.detach'),
        ),
      ),
    );
}

/**
 * Tells whether a request comes from the address a token was issued to.
 *
 * @remarks
 * Node's matcher also handles IPv4-mapped IPv6 peers on dual-stack
 * listeners, as for runner tokens.
 *
 * @param issued - Address of the runner that asked for the token.
 * @param remote - The request's direct socket peer.
 * @returns True when they are the same address.
 */
function samePeer(issued: string, remote: string): boolean {
  const issuedFamily = isIP(issued);
  const remoteFamily = isIP(remote);
  if (issuedFamily === 0 || remoteFamily === 0) return false;
  const peers = new BlockList();
  peers.addAddress(issued, issuedFamily === 4 ? 'ipv4' : 'ipv6');
  return peers.check(remote, remoteFamily === 4 ? 'ipv4' : 'ipv6');
}
