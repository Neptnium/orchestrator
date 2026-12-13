import type { BlockList } from 'node:net';
import { EGRESS_DECISION_PATH } from '@app/protocol';
import { parsePrivateNetworks } from './addresses.js';
import type { LogLevel } from './log.js';

/**
 * Configuration of the egress proxy, read from its environment.
 *
 * @remarks
 * The proxy holds no policy: it asks the server for each new
 * destination. Variables:
 * - `ORCH_EGRESS_PROXY_PORT` (3128) and `ORCH_EGRESS_PROXY_LISTEN_HOST`
 *   (`0.0.0.0`): where sandboxes reach it;
 * - `ORCH_EGRESS_SERVER_URL` (`http://server:3000`): the server, on the
 *   restricted network;
 * - `ORCH_EGRESS_TOKEN_FILE` (`/var/lib/orch/egress/proxy-token`): the
 *   credential the server writes at its start, sent with each question;
 * - `ORCH_EGRESS_PRIVATE_NETWORKS`: non-public networks it may connect to;
 * - `ORCH_LOG_LEVEL` (`info`).
 */
export interface EgressProxyConfig {
  /** Address the proxy listens on. */
  listenHost: string;
  /** Port the proxy listens on. */
  port: number;
  /** URL of the server's decision route. */
  decisionUrl: string;
  /** File holding the credential the decision route requires. */
  tokenFile: string;
  /** Non-public networks the proxy may connect to. */
  privateNetworks: BlockList;
  /** Lowest level logged. */
  logLevel: LogLevel;
}

/** Log levels the proxy accepts in `ORCH_LOG_LEVEL`. */
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Reads the proxy's configuration.
 *
 * @param env - Environment, usually `process.env`.
 * @returns The configuration.
 * @throws Error naming the first invalid variable.
 */
export function loadProxyConfig(env: NodeJS.ProcessEnv): EgressProxyConfig {
  const value = (name: string): string | undefined =>
    env[name] === undefined || env[name] === '' ? undefined : env[name];
  const port = Number(value('ORCH_EGRESS_PROXY_PORT') ?? '3128');
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error('Invalid configuration: ORCH_EGRESS_PROXY_PORT: expected a port');
  }
  const server = URL.parse(value('ORCH_EGRESS_SERVER_URL') ?? 'http://server:3000');
  if (server === null || (server.protocol !== 'http:' && server.protocol !== 'https:')) {
    throw new Error('Invalid configuration: ORCH_EGRESS_SERVER_URL: expected an http(s) URL');
  }
  let privateNetworks: BlockList;
  try {
    privateNetworks = parsePrivateNetworks(value('ORCH_EGRESS_PRIVATE_NETWORKS'));
  } catch (error) {
    throw new Error(
      `Invalid configuration: ORCH_EGRESS_PRIVATE_NETWORKS: ${(error as Error).message}`,
      { cause: error },
    );
  }
  const logLevel = (value('ORCH_LOG_LEVEL') ?? 'info') as LogLevel;
  if (!LOG_LEVELS.includes(logLevel)) {
    throw new Error('Invalid configuration: ORCH_LOG_LEVEL: expected debug, info, warn or error');
  }
  return {
    listenHost: value('ORCH_EGRESS_PROXY_LISTEN_HOST') ?? '0.0.0.0',
    port,
    decisionUrl: new URL(EGRESS_DECISION_PATH, server).toString(),
    tokenFile: value('ORCH_EGRESS_TOKEN_FILE') ?? '/var/lib/orch/egress/proxy-token',
    privateNetworks,
    logLevel,
  };
}
