import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { PREVIEW_GRANT_PATH, type Me, type PreviewGrant, type PreviewPorts } from '@app/protocol';
import { sql, type Selectable } from 'kysely';
import { userActor } from '../audit/audit-record.js';
import { AuditService } from '../audit/audit.service.js';
import { hashToken, randomToken } from '../common/crypto.js';
import { DATABASE, type Db } from '../db/database.js';
import type { PreviewGrantsTable } from '../db/schema.js';
import { goneBefore } from '../instances/server-instances.service.js';
import { OrganizationAccess } from '../organizations/organization-access.js';
import { readMe } from '../organizations/organization-store.js';
import { PreviewOrigin, type PreviewAddress } from './preview-origin.js';

const GRANT_SECONDS = 60;
/** Maximum duration of a redeemed preview browser cookie. */
export const PREVIEW_COOKIE_SECONDS = 20 * 60;
/** Preview credential name; the prefix requires Secure, host-only and root path. */
export const PREVIEW_COOKIE = '__Host-orch_preview';
const MAX_GRANTS_PER_LOGIN = 256;
const VALID_TOKEN = /^[a-zA-Z0-9_-]{43}$/;

/** Access checked against the session, its organization and its active runner. */
export interface PreviewAccess {
  /** Preview grant and its immutable authorization scope. */
  grant: Selectable<PreviewGrantsTable>;
  /** Currently recorded runner connection, preventing use after replacement. */
  connectionId: string;
  /** Current account of the login used for this grant. */
  user: Me;
  /** Current organization, or null for a personal session. */
  organizationId: string | null;
}

/** Issues short-lived, single-use signed grants and checks redeemed browser access. */
@Injectable()
export class PreviewGrants {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(OrganizationAccess) private readonly organizations: OrganizationAccess,
    @Inject(PreviewOrigin) private readonly origins: PreviewOrigin,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Creates the shared signing key on first startup; concurrent starts agree. */
  async start(): Promise<void> {
    await this.db
      .insertInto('preview_signing_key')
      .values({ singleton: true, secret: randomToken() })
      .onConflict((conflict) => conflict.column('singleton').doNothing())
      .execute();
  }

  /** Reads the connected runner's latest TCP listener snapshot.
   * @param sessionId - Authorized session.
   * @returns Ports that can currently be requested.
   */
  async ports(sessionId: string): Promise<PreviewPorts> {
    return { ports: (await this.target(sessionId))?.preview_ports ?? [] };
  }

  /** Issues a signed URL for a login with read access to a published port.
   * @param user - Authenticated account.
   * @param loginToken - The app login cookie.
   * @param sessionId - Authorized session.
   * @param port - Requested preview port.
   * @param appOrigin - The origin allowed to frame the preview.
   * @param request - For auditing.
   * @returns A one-use URL.
   */
  async issue(
    user: Me,
    loginToken: string,
    sessionId: string,
    port: number,
    appOrigin: string,
    request: IncomingMessage,
  ): Promise<PreviewGrant> {
    const address = this.origins.address(sessionId, port);
    return this.audit.audited(
      {
        action: 'preview.grant_issue',
        actor: userActor(user),
        target: { kind: 'session', id: sessionId },
        origin: this.audit.origin(request),
        metadata: { port },
      },
      async () => {
        if (!this.origins.permits(appOrigin, address)) {
          throw new HttpException(
            'Configure a separate HTTPS preview site for this app origin',
            503,
          );
        }
        const target = await this.target(sessionId);
        if (!target?.preview_ports.includes(port))
          throw new NotFoundException('Preview port is not available');
        const nonce = randomToken();
        const loginHash = hashToken(loginToken);
        const signature = await this.sign(nonce, address.origin);
        await this.db.transaction().execute(async (tx) => {
          await sql`select pg_advisory_xact_lock(hashtextextended(${`orch.preview.${loginHash}`}, 0))`.execute(
            tx,
          );
          await sql`delete from preview_grants where id in (
            select id from preview_grants where expires_at <= now() order by expires_at limit 64 for update skip locked
          )`.execute(tx);
          const { count } = await tx
            .selectFrom('preview_grants')
            .select((eb) => eb.fn.countAll<string>().as('count'))
            .where('login_hash', '=', loginHash)
            .where('expires_at', '>', sql<Date>`now()`)
            .executeTakeFirstOrThrow();
          if (Number(count) >= MAX_GRANTS_PER_LOGIN)
            throw new HttpException('Too many preview grants', 429);
          await tx
            .insertInto('preview_grants')
            .values({
              id: hashToken(nonce),
              login_hash: loginHash,
              session_id: sessionId,
              sandbox_id: target.sandbox_id,
              generation: target.generation,
              port,
              origin: address.origin,
              app_origin: appOrigin,
              expires_at: sql<Date>`now() + make_interval(secs => ${GRANT_SECONDS})`,
              cookie_hash: null,
            })
            .execute();
        });
        return { url: `${address.origin}${PREVIEW_GRANT_PATH}?grant=${nonce}.${signature}` };
      },
    );
  }

  /** Exchanges a valid grant exactly once for a host-only browser credential.
   * @param address - Preview origin receiving the request.
   * @param token - Signed grant from the URL.
   * @param request - For auditing.
   * @returns Raw cookie token, or null if refused.
   */
  async redeem(
    address: PreviewAddress,
    token: string,
    request: IncomingMessage,
  ): Promise<{ cookie: string; appOrigin: string } | null> {
    const [nonce, signature, extra] = token.split('.');
    if (
      extra !== undefined ||
      nonce === undefined ||
      signature === undefined ||
      !VALID_TOKEN.test(nonce) ||
      !VALID_TOKEN.test(signature)
    )
      return null;
    const expected = await this.sign(nonce, address.origin);
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;

    const grant = await this.db
      .selectFrom('preview_grants')
      .selectAll()
      .where('id', '=', hashToken(nonce))
      .where('cookie_hash', 'is', null)
      .where('expires_at', '>', sql<Date>`now()`)
      .executeTakeFirst();
    const access = await this.access(address, grant);
    if (access === null) return null;

    const cookie = randomToken();
    const redeemed = await this.db.transaction().execute(async (tx) => {
      const row = await tx
        .updateTable('preview_grants')
        .set({
          cookie_hash: hashToken(cookie),
          expires_at: sql<Date>`now() + make_interval(secs => ${PREVIEW_COOKIE_SECONDS})`,
        })
        .where('id', '=', access.grant.id)
        .where('cookie_hash', 'is', null)
        .where('expires_at', '>', sql<Date>`now()`)
        .returning('id')
        .executeTakeFirst();
      if (row === undefined) return false;
      await this.audit.recordIn(tx, {
        action: 'preview.grant_redeem',
        actor: userActor(access.user),
        target: { kind: 'session', id: address.sessionId },
        organizationId: access.organizationId,
        origin: this.audit.origin(request),
        metadata: { port: address.port },
        outcome: 'success',
      });
      return true;
    });
    return redeemed ? { cookie, appOrigin: access.grant.app_origin } : null;
  }

  /** Checks a preview credential and resolves its live runner.
   * @param address - Requested origin and target.
   * @param cookie - Preview browser credential.
   * @returns Scoped access, or null when the login, session or port lost access.
   */
  async authorize(address: PreviewAddress, cookie: string): Promise<PreviewAccess | null> {
    if (!VALID_TOKEN.test(cookie)) return null;
    const grant = await this.db
      .selectFrom('preview_grants')
      .selectAll()
      .where('cookie_hash', '=', hashToken(cookie))
      .where('expires_at', '>', sql<Date>`now()`)
      .executeTakeFirst();
    return this.access(address, grant);
  }

  private async access(
    address: PreviewAddress,
    grant: Selectable<PreviewGrantsTable> | undefined,
  ): Promise<PreviewAccess | null> {
    if (
      grant === undefined ||
      grant.origin !== address.origin ||
      grant.session_id !== address.sessionId ||
      grant.port !== address.port ||
      !this.origins.permits(grant.app_origin, address)
    )
      return null;
    const user = await readMe(this.db, { tokenHash: grant.login_hash });
    if (user === null) return null;
    let organizationId: string | null;
    try {
      organizationId = (
        await this.organizations.checkSession(user, address.sessionId, 'session.read')
      ).organization_id;
    } catch (error) {
      if (error instanceof HttpException && [401, 403, 404].includes(error.getStatus()))
        return null;
      throw error;
    }
    const target = await this.target(address.sessionId);
    if (
      target === undefined ||
      target.runner_connection_id === null ||
      target.sandbox_id !== grant.sandbox_id ||
      target.generation !== grant.generation ||
      !target.preview_ports.includes(address.port)
    )
      return null;
    return { grant, connectionId: target.runner_connection_id, user, organizationId };
  }

  private target(sessionId: string) {
    return this.db
      .selectFrom('sessions as s')
      .innerJoin('sandboxes as b', 'b.id', 's.sandbox_id')
      .innerJoin('server_instances as i', 'i.id', 'b.runner_server_id')
      .select(['b.id as sandbox_id', 'b.preview_ports', 'b.runner_connection_id', 'b.generation'])
      .where('s.id', '=', sessionId)
      .where('s.status', 'in', ['ready', 'running', 'waiting_permission'])
      .where('b.status', '=', 'running')
      .where('b.runner_connected', '=', true)
      .whereRef('b.preview_ports_connection_id', '=', 'b.runner_connection_id')
      .where('i.preview_url', 'is not', null)
      .where('i.heartbeat_at', '>', goneBefore())
      .executeTakeFirst();
  }

  private async sign(nonce: string, origin: string): Promise<string> {
    const { secret } = await this.db
      .selectFrom('preview_signing_key')
      .select('secret')
      .where('singleton', '=', true)
      .executeTakeFirstOrThrow();
    return createHmac('sha256', Buffer.from(secret, 'base64url'))
      .update(`preview-grant-v1\n${origin}\n${nonce}`)
      .digest('base64url');
  }
}
