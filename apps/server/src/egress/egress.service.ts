import { createHash, timingSafeEqual } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { mkdir, rename, writeFile } from 'node:fs/promises';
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
import { randomToken } from '../common/crypto.js';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { secrets } from '../common/secrets.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { projectSettingsOf } from '../project-settings/project-settings.service.js';
import { SANDBOX_PROVIDER, type SandboxProvider } from '../sandbox/sandbox-provider.js';
import { CommandsService } from '../sessions/commands.service.js';
import { urlHostRule } from './egress-allowlist.js';

/** Seconds the proxy may reuse an allowed or refused destination. */
export const EGRESS_DECISION_TTL_SECONDS = 10;

/** Seconds the proxy may reuse "unknown sandbox": a sandbox that just started is soon known. */
export const UNKNOWN_SANDBOX_TTL_SECONDS = 2;

/** At most one denial notice (log line and session event) per sandbox, host and port in this window. */
export const DENIAL_NOTICE_INTERVAL_MS = 60_000;

/** Most sandbox, host and port keys the notice throttle remembers. */
const MAX_THROTTLE_KEYS = 10_000;

/** How long the proxy's resolved addresses are reused, in milliseconds. */
const PROXY_ADDRESS_TTL_MS = 30_000;

/**
 * Shortest time between two lookups of the proxy's addresses when a peer
 * does not match (a restarted proxy may have a new address), in milliseconds.
 */
const PROXY_ADDRESS_RETRY_MS = 2_000;

/** How long a sandbox found at an address is reused, in milliseconds. */
const ADDRESS_CACHE_TTL_MS = 2_000;

/** Resolves a host name to every address (`dns.lookup` with `all: true`). */
export type ResolveAddresses = (host: string) => Promise<string[]>;

/**
 * Remembers when each key last got a notice, to send at most one per
 * interval.
 *
 * @remarks
 * Memory only, and bounded: a lost or evicted entry costs one more notice,
 * never a missed decision (decisions never depend on it).
 */
export class NoticeThrottle {
  private readonly last = new Map<string, number>();

  /**
   * Creates the throttle.
   *
   * @param intervalMs - Minimum time between two notices for one key.
   * @param maxKeys - Keys remembered; the oldest is forgotten first.
   */
  constructor(
    private readonly intervalMs: number,
    private readonly maxKeys: number = MAX_THROTTLE_KEYS,
  ) {}

  /**
   * Tells whether a key may get a notice now, and records it when it may.
   *
   * @param key - What the notice is about.
   * @param now - Current time in milliseconds.
   * @returns True when no notice for the key was sent within the interval.
   */
  take(key: string, now: number): boolean {
    const previous = this.last.get(key);
    if (previous !== undefined && now - previous < this.intervalMs) return false;
    this.last.delete(key);
    this.last.set(key, now);
    while (this.last.size > this.maxKeys) {
      const oldest = this.last.keys().next().value;
      if (oldest === undefined) break;
      this.last.delete(oldest);
    }
    return true;
  }
}

/** Prefix of the egress proxy's credential, so it is recognizable in a leak. */
export const EGRESS_TOKEN_PREFIX = 'egress_';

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
 * installation's (`ORCH_EGRESS_ALLOWLIST`), the configured git hosts (the
 * GitHub App, every source control connection), each session's repository
 * host, and each session's project additions. Everything is read from
 * Postgres and the provider at each decision; the caches here (the proxy's
 * addresses, a sandbox's address for 2 s, the notice throttle) only spare
 * lookups. A refusal is logged and told to the sandbox's sessions through
 * the runner (`session.network_denied`), at most once a minute per sandbox,
 * host and port.
 */
@Injectable()
export class EgressService {
  private readonly logger: JsonLogger;
  private readonly throttle = new NoticeThrottle(DENIAL_NOTICE_INTERVAL_MS);
  private proxyAddresses: { addresses: Set<string>; resolvedAt: number } | null = null;
  private readonly sandboxByAddress = new Map<
    string,
    { sandboxId: string | null; expiresAt: number }
  >();
  /** SHA-256 of the proxy's credential of this start; null before `start` or without a file. */
  private tokenHash: Buffer | null = null;
  /** Replaced by tests: how the proxy's host name is resolved. */
  resolveAddresses: ResolveAddresses = resolveAll;
  /** Replaced by tests: the clock of the caches and the throttle. */
  now: () => number = () => Date.now();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(SANDBOX_PROVIDER) private readonly provider: SandboxProvider,
    @Inject(CommandsService) private readonly commands: CommandsService,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('egress');
  }

  /**
   * Issues the egress proxy's credential for this start: a new random token,
   * written to `ORCH_EGRESS_TOKEN_FILE` (owner and group read only, replaced
   * atomically) and registered for redaction. The proxy reads the file for
   * each question, so a restart of the server needs nothing from it.
   *
   * @remarks
   * The credential binds the decision route to the proxy: the caller's
   * address alone could be one Docker gave a sandbox after the proxy was
   * recreated. It is not stored in Postgres: it is worth nothing after the
   * process that issued it, and a restart issues another.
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
    const token = `${EGRESS_TOKEN_PREFIX}${randomToken()}`;
    secrets.add(token);
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${String(process.pid)}.tmp`;
    await writeFile(temporary, `${token}\n`, { mode: 0o640 });
    await rename(temporary, file);
    this.tokenHash = sha256(token);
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
    if (!this.hasCredential(authorization)) throw new EgressCallerRefused();
    if (peer === undefined || !(await this.isProxy(peer))) throw new EgressCallerRefused();
    const host = normalizeEgressHost(request.host);
    if (host === null || isIP(normalize(request.address)) === 0) {
      return { allow: false, reason: 'invalid_host', ttlSeconds: EGRESS_DECISION_TTL_SECONDS };
    }
    if (this.config.egress.mode === 'open') {
      return { allow: true, reason: 'open_mode', ttlSeconds: EGRESS_DECISION_TTL_SECONDS };
    }
    const sandboxId = await this.sandboxAt(normalize(request.address));
    if (sandboxId === null) {
      return { allow: false, reason: 'unknown_sandbox', ttlSeconds: UNKNOWN_SANDBOX_TTL_SECONDS };
    }
    const sessions = await this.db
      .selectFrom('sessions')
      .leftJoin('projects', 'projects.id', 'sessions.project_id')
      .select(['sessions.id', 'sessions.repo_url', 'projects.settings'])
      .where('sessions.sandbox_id', '=', sandboxId)
      .where('sessions.status', 'not in', TERMINAL_SESSION_STATUSES)
      .execute();
    const rules = [...this.config.egress.allowlist, ...(await this.gitHostRules())];
    for (const session of sessions) {
      const repository = session.repo_url === null ? null : urlHostRule(session.repo_url);
      if (repository !== null) rules.push(repository);
      if (session.settings !== null) {
        for (const text of projectSettingsOf({ settings: session.settings }).egress.allowedHosts) {
          const rule = parseEgressRule(text);
          if (rule !== null) rules.push(rule);
        }
      }
    }
    if (egressAllowed(rules, host, request.port)) {
      return { allow: true, reason: 'allowed', ttlSeconds: EGRESS_DECISION_TTL_SECONDS };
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
    return { allow: false, reason: 'not_allowed', ttlSeconds: EGRESS_DECISION_TTL_SECONDS };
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
    if (!this.throttle.take(`${sandboxId}|${host}|${port}`, this.now())) return;
    this.logger.warn('egress denied', { sandboxId, sessionIds, host, port });
    if (sessionIds.length === 0) return;
    await this.db.transaction().execute(async (tx) => {
      for (const sessionId of sessionIds) {
        await this.commands.enqueue(tx, sandboxId, {
          kind: 'session.network_denied',
          sessionId,
          host,
          port,
        });
      }
    });
    this.commands.notify(sandboxId);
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
   * Finds the running sandbox at an address, through a 2-second cache.
   *
   * @param address - Normalized client address.
   * @returns The sandbox id, or null.
   */
  private async sandboxAt(address: string): Promise<string | null> {
    const now = this.now();
    const cached = this.sandboxByAddress.get(address);
    if (cached !== undefined && cached.expiresAt > now) return cached.sandboxId;
    const sandboxId = await this.provider.sandboxAt(address);
    for (const [key, entry] of this.sandboxByAddress) {
      if (entry.expiresAt <= now) this.sandboxByAddress.delete(key);
    }
    this.sandboxByAddress.set(address, { sandboxId, expiresAt: now + ADDRESS_CACHE_TTL_MS });
    return sandboxId;
  }

  /**
   * Tells whether a request carries the proxy's credential of this start.
   *
   * @param authorization - The `Authorization` header.
   * @returns True for `Bearer <credential>`, compared in constant time.
   */
  private hasCredential(authorization: string | undefined): boolean {
    const match = /^Bearer (\S+)$/.exec(authorization ?? '');
    if (this.tokenHash === null || match?.[1] === undefined) return false;
    return timingSafeEqual(sha256(match[1]), this.tokenHash);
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
