import { ServerResponse, type IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { hostname } from 'node:os';
import type { Duplex } from 'node:stream';
import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { canonicalHostname, hostnameFromHost, singleHost } from './http-host.js';
import { JsonLogger, LOGGER } from './logger.js';

const localAddresses = new BlockList();
localAddresses.addSubnet('127.0.0.0', 8);
localAddresses.addSubnet('10.0.0.0', 8);
localAddresses.addSubnet('172.16.0.0', 12);
localAddresses.addSubnet('192.168.0.0', 16);
localAddresses.addSubnet('169.254.0.0', 16);
localAddresses.addAddress('::1', 'ipv6');
localAddresses.addSubnet('fc00::', 7, 'ipv6');
localAddresses.addSubnet('fe80::', 10, 'ipv6');

const WARNING_INTERVAL_MS = 10_000;
const CONTENT_TYPE = 'text/plain; charset=utf-8';
const REFUSAL_BODY =
  'Host refused. Check ORCH_ALLOWED_HOSTS or ORCH_PUBLIC_ORIGIN. For previews, check ORCH_PREVIEW_HOST.\n';

/** Accepts known hostnames and local IP literals and answers refused Hosts on all listeners. */
@Injectable()
export class AllowedHosts {
  private readonly names: ReadonlySet<string>;
  private readonly logger: JsonLogger;
  private warnAfter = 0;

  constructor(@Inject(APP_CONFIG) config: AppConfig, @Inject(LOGGER) logger: JsonLogger) {
    this.logger = logger.child('http-host');
    // Compose egress and direct instance forwarding use service and machine names.
    const names = new Set(['localhost', 'server', ...config.allowedHosts]);
    const addresses = [
      hostname(),
      new URL(config.sandbox.runnerServerUrl).hostname,
      ...(config.publicOrigin === null ? [] : [new URL(config.publicOrigin).hostname]),
      ...(config.internalUrl === null ? [] : [new URL(config.internalUrl).hostname]),
    ];
    for (const address of addresses) {
      const name = canonicalHostname(address);
      if (name !== null && name !== '0.0.0.0' && name !== '[::]') names.add(name);
    }
    this.names = names;
  }

  /**
   * Validates Host using the local allowlist, without forwarded headers or DNS.
   * @param request - Request before routing, including WebSocket upgrades.
   * @returns True for a known hostname or a loopback, private or link-local IP literal.
   */
  allows(request: IncomingMessage): boolean {
    const name = hostnameFromHost(singleHost(request));
    if (name === null) return false;
    if (this.names.has(name)) return true;
    const literal = name.startsWith('[') ? name.slice(1, -1) : name;
    const family = isIP(literal);
    return family !== 0 && localAddresses.check(literal, family === 4 ? 'ipv4' : 'ipv6');
  }

  /**
   * Warns at a bounded rate and refuses an unknown Host with configuration guidance.
   * @param request - Request whose Host was refused.
   * @param output - HTTP response or socket waiting for an upgrade.
   */
  refuse(request: IncomingMessage, output: ServerResponse | Duplex): void {
    const now = performance.now();
    if (now >= this.warnAfter) {
      this.warnAfter = now + WARNING_INTERVAL_MS;
      this.logger.warn('request Host refused', {
        host: singleHost(request)?.slice(0, 256) ?? null,
        client: request.socket.remoteAddress,
      });
    }
    if (output instanceof ServerResponse) {
      output
        .writeHead(421, {
          'Cache-Control': 'no-store',
          'Content-Type': CONTENT_TYPE,
          Connection: 'close',
        })
        .end(REFUSAL_BODY);
      return;
    }
    output.end(
      `HTTP/1.1 421 Misdirected Request\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: ${CONTENT_TYPE}\r\nContent-Length: ${Buffer.byteLength(REFUSAL_BODY)}\r\n\r\n${REFUSAL_BODY}`,
    );
  }
}
