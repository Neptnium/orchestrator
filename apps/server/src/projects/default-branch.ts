import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { GitBranchNameSchema } from '@app/protocol';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';

/** Default branch of a project whose repository's `HEAD` cannot be read. */
export const FALLBACK_DEFAULT_BRANCH = 'main';

/** Longest wait for a repository's ref advertisement, in milliseconds. */
export const DEFAULT_BRANCH_LOOKUP_TIMEOUT_MS = 5_000;

/** Bytes of the ref advertisement read at most; `HEAD` comes first. */
const MAX_ADVERTISEMENT_BYTES = 64 * 1024;

/**
 * Finds the branch `HEAD` points to in a git smart-HTTP ref advertisement.
 *
 * @remarks
 * The first ref line of `GET <repo>/info/refs?service=git-upload-pack`
 * lists the server's capabilities, among them
 * `symref=HEAD:refs/heads/<branch>`. The name must be followed by a
 * separator, so a partial read never yields a truncated name.
 *
 * @param advertisement - Start of the response body.
 * @returns The branch, or null when absent or not a valid branch name.
 */
export function parseHeadSymref(advertisement: string): string | null {
  const match = /symref=HEAD:refs\/heads\/([^\s\0]+)[\s\0]/.exec(advertisement);
  const branch = match?.[1];
  if (branch === undefined) return null;
  return GitBranchNameSchema.safeParse(branch).success ? branch : null;
}

/**
 * Thrown when a repository's hostname has no public address: the lookup
 * never connects to loopback, private, link-local or other special ranges.
 */
export class NonPublicDestinationError extends Error {
  /** Error code, like the `ENOTFOUND` of a failed lookup. */
  readonly code = 'ENONPUBLIC';

  /**
   * Builds the error.
   *
   * @param host - The hostname or address refused.
   */
  constructor(host: string) {
    super(`${host} does not resolve to a public address`);
    this.name = 'NonPublicDestinationError';
  }
}

/** Address ranges the lookup never connects to: everything but the public internet. */
const NON_PUBLIC = ((): BlockList => {
  const list = new BlockList();
  const ipv4: [string, number][] = [
    ['0.0.0.0', 8], // "this" network
    ['10.0.0.0', 8], // private
    ['100.64.0.0', 10], // carrier-grade NAT
    ['127.0.0.0', 8], // loopback
    ['169.254.0.0', 16], // link-local, cloud metadata endpoints
    ['172.16.0.0', 12], // private
    ['192.0.0.0', 24], // IETF protocol assignments
    ['192.0.2.0', 24], // documentation
    ['192.88.99.0', 24], // 6to4 relay anycast
    ['192.168.0.0', 16], // private
    ['198.18.0.0', 15], // benchmarking
    ['198.51.100.0', 24], // documentation
    ['203.0.113.0', 24], // documentation
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, broadcast
  ];
  // IPv4-mapped addresses (`::ffff:a.b.c.d`) are checked against the IPv4
  // rules by `BlockList` itself.
  const ipv6: [string, number][] = [
    ['::', 96], // unspecified, loopback, IPv4-compatible
    ['64:ff9b::', 96], // NAT64, embeds an IPv4 address
    ['64:ff9b:1::', 48], // local-use NAT64
    ['100::', 64], // discard
    ['2001::', 23], // IETF protocol assignments, Teredo
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // 6to4, embeds an IPv4 address
    ['fc00::', 7], // unique local
    ['fe80::', 10], // link-local
    ['fec0::', 10], // site-local (deprecated)
    ['ff00::', 8], // multicast
  ];
  for (const [network, prefix] of ipv4) list.addSubnet(network, prefix, 'ipv4');
  for (const [network, prefix] of ipv6) list.addSubnet(network, prefix, 'ipv6');
  return list;
})();

/**
 * Tells whether an IP address is on the public internet.
 *
 * @param address - An IPv4 or IPv6 address, as `dns.lookup` returns it.
 * @returns False for loopback, private, link-local, documentation,
 *   multicast and other special ranges, and for anything that is not an IP.
 */
export function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 0) return false;
  try {
    return !NON_PUBLIC.check(address, version === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

/** Resolves a hostname to every address (`dns.lookup` with `all: true`). */
export type ResolveAll = (hostname: string, family: number) => Promise<LookupAddress[]>;

/**
 * Builds a `lookup` for sockets that only connects to public addresses.
 *
 * @remarks
 * Used as the `lookup` option of the HTTPS request, so the address checked
 * is the address connected to: a hostname that resolves to a private
 * address (or changes its answer between two lookups) is refused at
 * connection time. Non-public addresses are dropped; no address left fails
 * the connection with {@link NonPublicDestinationError}.
 *
 * @param resolve - The resolver (tests replace it).
 * @returns A `net.LookupFunction`.
 */
export function publicOnlyLookup(
  resolve: ResolveAll = (hostname, family) => dnsLookup(hostname, { all: true, family }),
): LookupFunction {
  return (hostname, options, callback) => {
    const family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family;
    const all = options.all === true;
    resolve(hostname, family ?? 0).then(
      (addresses) => {
        const allowed = addresses.filter((entry) => isPublicAddress(entry.address));
        const first = allowed[0];
        if (first === undefined) callback(new NonPublicDestinationError(hostname), all ? [] : '');
        else if (all) callback(null, allowed);
        else callback(null, first.address, first.family);
      },
      (error: unknown) => {
        callback(error as NodeJS.ErrnoException, all ? [] : '');
      },
    );
  };
}

/** Answer of an {@link AdvertisementGet}. */
export interface AdvertisementResponse {
  /** HTTP status. */
  status: number;
  /** Body chunks; leaving the iteration early closes the response. */
  body: AsyncIterable<Uint8Array>;
}

/** Performs the GET of a ref advertisement. */
export type AdvertisementGet = (url: URL, signal: AbortSignal) => Promise<AdvertisementResponse>;

/**
 * GET over HTTPS that only reaches public addresses.
 *
 * @remarks
 * An address given literally in the URL is checked here (no lookup runs for
 * it); a hostname is checked by {@link publicOnlyLookup} when the socket
 * connects. No connection reuse, no redirects followed, no credentials.
 *
 * @param url - URL to read.
 * @param signal - Aborts the request.
 * @returns Status and body.
 * @throws NonPublicDestinationError for a non-public destination; any
 *   network or TLS error.
 */
export const publicHttpsGet: AdvertisementGet = (url, signal) => {
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) !== 0 && !isPublicAddress(literal)) {
    return Promise.reject(new NonPublicDestinationError(literal));
  }
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      { method: 'GET', agent: false, lookup: publicOnlyLookup(), signal },
      (response) => {
        resolve({ status: response.statusCode ?? 0, body: response });
      },
    );
    outgoing.on('error', reject);
    outgoing.end();
  });
};

/**
 * Reads the default branch of a public repository over git's smart HTTP
 * protocol.
 *
 * @remarks
 * One GET to `<repo>/info/refs?service=git-upload-pack`, to public
 * addresses only ({@link publicHttpsGet}), without credentials, without
 * following redirects, bounded in time and size. The URL has already passed
 * `RepoUrlSchema` (`https`, a domain name, no credentials).
 *
 * @param repoUrl - Repository URL.
 * @param options - Transport (tests replace it) and timeout.
 * @returns The branch, or null when the repository does not say.
 * @throws NonPublicDestinationError when the host has no public address;
 *   any network error or timeout.
 */
export async function readDefaultBranch(
  repoUrl: string,
  options: { get?: AdvertisementGet; timeoutMs?: number } = {},
): Promise<string | null> {
  const url = new URL(repoUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/info/refs`;
  url.search = 'service=git-upload-pack';
  url.hash = '';
  const response = await (options.get ?? publicHttpsGet)(
    url,
    AbortSignal.timeout(options.timeoutMs ?? DEFAULT_BRANCH_LOOKUP_TIMEOUT_MS),
  );
  if (response.status < 200 || response.status >= 300) {
    await response.body[Symbol.asyncIterator]().return?.();
    return null;
  }
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  // Leaving the loop early closes the response.
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    text += decoder.decode(chunk, { stream: true });
    const branch = parseHeadSymref(text);
    if (branch !== null || bytes >= MAX_ADVERTISEMENT_BYTES) return branch;
  }
  return parseHeadSymref(text);
}

/**
 * Picks the default branch of a new project when the request does not give
 * one.
 *
 * @remarks
 * Reads the repository's `HEAD` ({@link readDefaultBranch}) unless
 * `ORCH_REPO_HEAD_LOOKUP` is off, and falls back to
 * {@link FALLBACK_DEFAULT_BRANCH}: a project is created even when the
 * repository cannot be reached.
 */
@Injectable()
export class DefaultBranchResolver {
  private readonly logger: JsonLogger;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(LOGGER) logger: JsonLogger,
  ) {
    this.logger = logger.child('projects');
  }

  /**
   * Returns the default branch of a repository.
   *
   * @param repoUrl - Repository URL (validated).
   * @returns Its `HEAD` branch, or {@link FALLBACK_DEFAULT_BRANCH}.
   */
  async resolve(repoUrl: string): Promise<string> {
    return (await this.lookup(repoUrl)) ?? FALLBACK_DEFAULT_BRANCH;
  }

  /**
   * Reads the branch a repository's `HEAD` points to, without a fallback.
   *
   * @remarks
   * Used by projects that follow the remote (`defaultBranchAuto`): when the
   * remote cannot be read they keep the branch they have.
   *
   * @param repoUrl - Repository URL (validated).
   * @returns Its `HEAD` branch, or null when the lookup is off or fails.
   */
  async lookup(repoUrl: string): Promise<string | null> {
    if (!this.config.projects.repoHeadLookup) return null;
    try {
      const branch = await readDefaultBranch(repoUrl);
      if (branch !== null) return branch;
      this.logger.info('repository did not name its default branch', { repoUrl });
    } catch (error) {
      this.logger.warn('reading the repository default branch failed', {
        repoUrl,
        error: String(error),
      });
    }
    return null;
  }
}
