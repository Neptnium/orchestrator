import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { OrganizationPoliciesService } from '../organizations/organization-policies.service.js';
import { allowedProjectHosts } from '../organizations/policy-checks.js';
import { lookup as dnsLookup } from 'node:dns/promises';
import { link, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import {
  type EgressDecision,
  type EgressDecisionRequest,
  type EgressRule,
  egressAllowed,
  normalizeEgressHost,
  parseEgressRule,
  TERMINAL_SESSION_STATUSES,
} from '@app/protocol';
import { sql } from 'kysely';
import { randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { projectSettingsOf } from '../project-settings/project-settings.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import { CommandsService } from '../sessions/commands.service.js';
import { urlHostRule } from './egress-allowlist.js';
import { readInstallationEgressRules } from './installation-egress-rules.js';

/**
 * Seconds the proxy may reuse an answer: none. Docker hands a released
 * address to the next container, so an answer holds only for the
 * connection it was asked for; the proxy asks again for each one and
 * re-checks open tunnels (the answer's `sandbox` names whom it was for).
 */
export const EGRESS_DECISION_TTL_SECONDS = 0;

/** At most one denial notice (log line and session event) per sandbox, host and port in this window. */
export const DENIAL_NOTICE_INTERVAL_MS = 60_000;

/** How long the proxy's resolved addresses are reused, in milliseconds. */
const PROXY_ADDRESS_TTL_MS = 30_000;

/**
 * Shortest time between two lookups of the proxy's addresses when a peer
 * does not match (a restarted proxy may have a new address), in milliseconds.
 */
const PROXY_ADDRESS_RETRY_MS = 2_000;

/** Resolves a host name to every address (`dns.lookup` with `all: true`). */
export type ResolveAddresses = (host: string) => Promise<string[]>;

/** Prefix of the egress proxy's credential, so it is recognizable in a leak. */
export const EGRESS_TOKEN_PREFIX = 'egress_';

const tokenPattern = new RegExp(`^${EGRESS_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

/** Why the decision route refuses its caller. */
export class EgressCallerRefused extends Error {
  /** Creates the error. */
  constructor() {
    super('caller is not the egress proxy');
    this.name = 'EgressCallerRefused';
  }
}

/**
 * Decides which destinations a restricted sandbox may reach, for the
 * egress proxy (docs/protocol.md, "Network egress").
 *
 * @remarks
 * The proxy names the client's address and the destination; the server
 * finds the running sandbox at that address on the restricted network and
 * its sessions, and checks the destination against their allowlist: the
 * installation's (Settings › Network, `readInstallationEgressRules`), the
 * configured git hosts (the GitHub App, every source control connection),
 * each session's repository host, and each session's project additions. Everything is read from
 * Postgres and the provider at each decision, the sandbox at an address
 * included, and answers carry `ttlSeconds` 0 and the sandbox they are for:
 * Docker hands a released address to the next container. The caches here
 * (the proxy's own addresses) decide nothing about a
 * sandbox. A refusal is logged and told to the sandbox's sessions through
 * the runner (`session.network_denied`), at most once a minute per sandbox,
 * host and port.
 */
@Injectable()
export class EgressService {
  private readonly logger: JsonLogger;
  private proxyAddresses: { addresses: Set<string>; resolvedAt: number } | null = null;
  /** Replaced by tests: how the proxy's host name is resolved. */
  resolveAddresses: ResolveAddresses = resolveAll;
  /** Replaced by tests: the clock of the DNS cache. */
  now: () => number = () => Date.now();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(OrganizationPoliciesService) private readonly policies: OrganizationPoliciesService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('egress');
  }

  /**
   * Initializes the proxy's shared credential file, readable by its owner and group.
   *
   * @remarks
   * The proxy and every serving replica read the same file. Publishing it
   * atomically without replacing an existing file lets replicas start in
   * either order without invalidating the credential.
   *
   * In `restricted` mode it also checks the restricted network once
   * (`SandboxProvider.checkRestrictedEgress`) and logs an error when the
   * engine does not isolate it; the provider checks again before each
   * restricted sandbox and refuses to create one, so the server stays up
   * for everything else.
   *
   * @throws Error when the file cannot be written.
   */
  async start(): Promise<void> {
    if (this.config.egress.mode === 'restricted') {
      await this.provider.checkRestrictedEgress().catch((error: unknown) => {
        this.logger.error(
          'restricted egress cannot be enforced: no restricted sandbox will start',
          {
            error: error instanceof Error ? error.message : String(error),
          },
        );
      });
    }
    const file = this.config.egress.tokenFile;
    if (file === null) return;
    const existing = await readCredential(file);
    if (existing !== null) {
      secrets.add(existing);
      return;
    }
    const token = `${EGRESS_TOKEN_PREFIX}${randomToken()}`;
    const temporary = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(temporary, `${token}\n`, { mode: 0o640, flag: 'wx' });
    try {
      await link(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      await rm(temporary, { force: true });
    }
    const shared = await readCredential(file);
    if (shared === null) throw new Error('Egress proxy credential disappeared during startup');
    secrets.add(shared);
  }

  /**
   * Answers the egress proxy about one destination of one client.
   *
   * @param request - Client address and destination, as the proxy sent them.
   * @param peer - Direct socket peer of the request: must be the proxy.
   * @param authorization - `Authorization` header: `Bearer <the proxy's credential>`.
   * @returns The decision and how long the proxy may reuse it.
   * @throws EgressCallerRefused when the credential is missing or wrong, or
   *   the peer is not one of the proxy's addresses.
   * @throws Error when the database or the provider fails (the proxy then refuses).
   */
  async decide(
    request: EgressDecisionRequest,
    peer: string | undefined,
    authorization: string | undefined,
  ): Promise<EgressDecision> {
    if (!(await this.hasCredential(authorization))) throw new EgressCallerRefused();
    if (peer === undefined || !(await this.isProxy(peer))) throw new EgressCallerRefused();
    const ttlSeconds = EGRESS_DECISION_TTL_SECONDS;
    const host = normalizeEgressHost(request.host);
    if (host === null || isIP(normalize(request.address)) === 0) {
      return { allow: false, reason: 'invalid_host', ttlSeconds, sandbox: null };
    }
    if (this.config.egress.mode === 'open') {
      return { allow: true, reason: 'open_mode', ttlSeconds, sandbox: null };
    }
    // Looked up for each question: Docker hands a released address to the
    // next container, so no answer about an address outlives the moment.
    const sandboxId = await this.provider.sandboxAt(normalize(request.address));
    const sandbox =
      sandboxId === null
        ? undefined
        : await this.db
            .selectFrom('sandboxes')
            .select('generation')
            .where('id', '=', sandboxId)
            .where('status', 'in', ['starting', 'running'])
            .executeTakeFirst();
    if (sandboxId === null || sandbox === undefined) {
      return { allow: false, reason: 'unknown_sandbox', ttlSeconds, sandbox: null };
    }
    const identity = `${sandboxId}:${String(sandbox.generation)}`;
    const sessions = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select([
        'sessions.id',
        'sessions.repo_url',
        'sessions.repository_snapshot',
        'projects.settings',
        'projects.organization_id',
      ])
      .where('sessions.sandbox_id', '=', sandboxId)
      .where('sessions.status', 'not in', TERMINAL_SESSION_STATUSES)
      .execute();
    const rules = [
      ...(await readInstallationEgressRules(this.db, this.config)),
      ...(await this.gitHostRules()),
    ];
    for (const session of sessions) {
      const repository = session.repo_url === null ? null : urlHostRule(session.repo_url);
      if (repository !== null) rules.push(repository);
      for (const checkout of session.repository_snapshot ?? []) {
        const rule = urlHostRule(checkout.repoUrl);
        if (rule !== null) rules.push(rule);
      }
      if (session.settings !== null) {
        const layers = await this.policies.layers(this.db, session.organization_id);
        for (const text of allowedProjectHosts(
          layers,
          projectSettingsOf({ settings: session.settings }).egress.allowedHosts,
        )) {
          const rule = parseEgressRule(text);
          if (rule !== null) rules.push(rule);
        }
      }
    }
    if (egressAllowed(rules, host, request.port)) {
      return { allow: true, reason: 'allowed', ttlSeconds, sandbox: identity };
    }
    await this.noticeDenial(
      sandboxId,
      sessions.map((session) => session.id),
      host,
      request.port,
    ).catch((error: unknown) => {
      // The refusal stands; only its notice is lost.
      this.logger.warn('egress denial notice failed', {
        sandboxId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { allow: false, reason: 'not_allowed', ttlSeconds, sandbox: identity };
  }

  /**
   * Logs a refusal and tells the sandbox's sessions, unless one was told
   * within {@link DENIAL_NOTICE_INTERVAL_MS} for the same host and port.
   *
   * @param sandboxId - The refused sandbox.
   * @param sessionIds - Its sessions that have not ended.
   * @param host - Destination host, normalized.
   * @param port - Destination port.
   */
  private async noticeDenial(
    sandboxId: string,
    sessionIds: readonly string[],
    host: string,
    port: number,
  ): Promise<void> {
    const admitted = await this.db.transaction().execute(async (tx) => {
      const now = sql<Date>`statement_timestamp()`;
      const expiresAt = sql<Date>`${now} + ${DENIAL_NOTICE_INTERVAL_MS} * interval '1 millisecond'`;
      const notice = await tx
        .insertInto('egress_denial_notices')
        .values({ sandbox_id: sandboxId, host, port, expires_at: expiresAt })
        .onConflict((conflict) =>
          conflict
            .columns(['sandbox_id', 'host', 'port'])
            .doUpdateSet({ expires_at: expiresAt })
            .where('egress_denial_notices.expires_at', '<=', now),
        )
        .returning('sandbox_id')
        .executeTakeFirst();
      if (notice === undefined) return false;
      for (const sessionId of sessionIds) {
        await this.commands.enqueue(tx, sandboxId, {
          kind: 'session.network_denied',
          sessionId,
          host,
          port,
        });
      }
      await sql`
        delete from egress_denial_notices where (sandbox_id, host, port) in (
          select sandbox_id, host, port from egress_denial_notices
          where expires_at <= statement_timestamp()
          order by expires_at limit 100 for update skip locked
        )
      `.execute(tx);
      return true;
    });
    if (admitted) {
      this.logger.warn('egress denied', { sandboxId, sessionIds, host, port });
      if (sessionIds.length > 0) this.commands.notify(sandboxId);
    }
  }

  /**
   * Rules for the configured git hosts: the GitHub App's repository and API
   * hosts, and the base URL of every source control connection in use.
   *
   * @returns The rules.
   */
  private async gitHostRules(): Promise<EgressRule[]> {
    const urls: string[] = [];
    if (this.config.gitHost.provider === 'github') {
      urls.push(`https://${this.config.gitHost.github.host}`, this.config.gitHost.github.apiUrl);
    }
    const connections = await this.db
      .selectFrom('source_control_connections')
      .select('base_url')
      .where('removed_at', 'is', null)
      .execute();
    urls.push(...connections.map((connection) => connection.base_url));
    return urls.flatMap((url) => urlHostRule(url) ?? []);
  }

  /**
   * Tells whether a request carries the proxy's shared credential.
   *
   * @param authorization - The `Authorization` header.
   * @returns True for `Bearer <credential>`, compared in constant time.
   */
  private async hasCredential(authorization: string | undefined): Promise<boolean> {
    const match = /^Bearer (\S+)$/.exec(authorization ?? '');
    const file = this.config.egress.tokenFile;
    if (file === null || match?.[1] === undefined || !tokenPattern.test(match[1])) return false;
    const token = await readCredential(file).catch(() => null);
    return token !== null && timingSafeEqual(sha256(match[1]), sha256(token));
  }

  /**
   * Tells whether a socket peer is the egress proxy: one of the addresses
   * its host name resolves to (an IP address resolves to itself).
   *
   * @param peer - Direct socket peer of the request.
   * @returns True for the proxy.
   */
  private async isProxy(peer: string): Promise<boolean> {
    const address = normalize(peer);
    const now = this.now();
    const cached = this.proxyAddresses;
    if (cached !== null && now - cached.resolvedAt < PROXY_ADDRESS_TTL_MS) {
      if (cached.addresses.has(address)) return true;
      if (now - cached.resolvedAt < PROXY_ADDRESS_RETRY_MS) return false;
    }
    const host = this.config.egress.proxyHost;
    let addresses: string[];
    try {
      addresses = isIP(host) === 0 ? await this.resolveAddresses(host) : [host];
    } catch (error) {
      this.logger.warn('egress proxy address lookup failed', {
        host,
        error: (error as Error).message,
      });
      return false;
    }
    this.proxyAddresses = { addresses: new Set(addresses.map(normalize)), resolvedAt: now };
    return this.proxyAddresses.addresses.has(address);
  }
}

async function readCredential(file: string): Promise<string | null> {
  try {
    const token = (await readFile(file, 'utf8')).trim();
    if (!tokenPattern.test(token)) throw new Error('Invalid egress proxy credential file');
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Hashes a token, so two of any length compare in constant time.
 *
 * @param token - The token.
 * @returns Its SHA-256.
 */
function sha256(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

/**
 * Resolves a host name to every address, in the resolver's order.
 *
 * @param host - Host name.
 * @returns The addresses.
 * @throws Error when the name does not resolve.
 */
async function resolveAll(host: string): Promise<string[]> {
  return (await dnsLookup(host, { all: true, order: 'verbatim' })).map((entry) => entry.address);
}

/**
 * Normalizes an IP address for comparison: lowercase, and an IPv4-mapped
 * IPv6 address (`::ffff:a.b.c.d`) as its IPv4 address.
 *
 * @param address - An IP address.
 * @returns The comparable form.
 */
function normalize(address: string): string {
  const lower = address.toLowerCase();
  return lower.startsWith('::ffff:') && lower.includes('.') ? lower.slice(7) : lower;
}
