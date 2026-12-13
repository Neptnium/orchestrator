import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Inject, Injectable } from '@nestjs/common';
import { ARTIFACT_UPLOAD_TIMEOUT_MS, RUNNER_CA_CERT_ENV } from '@app/protocol';
import { sql } from 'kysely';
import { JsonLogger, LOGGER } from '../common/logger.js';
import { APP_CONFIG, type AppConfig } from '../config/config.js';
import { DATABASE, type Db } from '../db/database.js';
import { openFor, sealFor } from '../environment/environment-cipher.js';
import {
  generateRunnerCa,
  issueRunnerCertificate,
  type CertificateKeyPair,
} from './certificates.js';

const CA_AAD = 'internal-runner-ca';
const RENEW_INTERVAL_MS = 12 * 60 * 60 * 1000;
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;

/** Maintains the installation's shared runner CA and this instance's TLS listener. */
@Injectable()
export class RunnerTls {
  private certificate: string | null = null;
  private renewal: NodeJS.Timeout | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(LOGGER) private readonly logger: JsonLogger,
  ) {}

  /**
   * Makes the advertised endpoint and public CA available at provisioning.
   *
   * @returns The environment to give an ordinary or sign-in sandbox.
   * @throws Error if TLS is enabled and startup has not initialized the CA.
   */
  environment(): Record<string, string> {
    if (this.config.sandbox.runnerTls !== null && this.certificate === null) {
      throw new Error('Runner TLS was not initialized');
    }
    return {
      ORCH_SERVER_URL: this.config.sandbox.runnerServerUrl,
      ...(this.certificate === null ? {} : { [RUNNER_CA_CERT_ENV]: this.certificate }),
    };
  }

  /**
   * Prepares the HTTPS server before the provisioning workers start.
   *
   * @param handleRequest - Dispatcher for the runner HTTP routes.
   * @returns The server to bind and attach the WebSocket gateway to, or null in off mode.
   * @throws Error if the CA or leaf cannot be loaded or issued.
   */
  async prepare(handleRequest: RequestListener): Promise<Server | null> {
    const settings = this.config.sandbox.runnerTls;
    if (settings === null) return null;
    const url = new URL(this.config.sandbox.runnerServerUrl);
    const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    const ca = await this.loadCa(settings.externalCa);
    const leaf = await issueRunnerCertificate(ca, hostname);
    // Export only the certificate even when a supplied PEM also contains other blocks.
    this.certificate = new X509Certificate(ca.certificate).toString();
    const server = createServer(
      { cert: leaf.certificate, key: leaf.key, requestTimeout: ARTIFACT_UPLOAD_TIMEOUT_MS },
      handleRequest,
    );
    let expiresAt = new X509Certificate(leaf.certificate).validToDate.getTime();
    this.renewal = setInterval(() => {
      if (Date.now() + RENEW_BEFORE_MS < expiresAt) return;
      void issueRunnerCertificate(ca, hostname)
        .then((next) => {
          server.setSecureContext({ cert: next.certificate, key: next.key });
          expiresAt = new X509Certificate(next.certificate).validToDate.getTime();
        })
        .catch((error: unknown) => {
          this.logger.error('runner TLS renewal failed', {
            error: error instanceof Error ? error.message : 'unknown error',
          });
        });
    }, RENEW_INTERVAL_MS);
    this.renewal.unref();
    return server;
  }

  /**
   * Binds the runner listener on the configured address.
   *
   * @param server - Prepared listener, or null when disabled.
   * @returns The local URL of the listener, or null when disabled.
   * @throws Error if the address cannot be bound.
   */
  async listen(server: Server | null): Promise<string | null> {
    if (server === null || this.config.sandbox.runnerTls === null) return null;
    const { listenHost } = this.config;
    const { port } = this.config.sandbox.runnerTls;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const host = listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost;
    const url = new URL(this.config.sandbox.runnerServerUrl);
    url.protocol = 'https:';
    url.hostname = isIpv6(host) ? `[${host}]` : host;
    url.port = String(address.port);
    this.logger.info('runner TLS listener ready', { url: url.origin });
    return url.origin;
  }

  /**
   * Stops certificate renewal and closes the HTTPS listener.
   *
   * @param server - The listener to close, or null when disabled.
   * @returns Resolves when the listener is closed.
   */
  async close(server: Server | null): Promise<void> {
    if (this.renewal !== null) clearInterval(this.renewal);
    if (server === null) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
      server.closeAllConnections();
    });
  }

  private async loadCa(
    external: NonNullable<AppConfig['sandbox']['runnerTls']>['externalCa'],
  ): Promise<CertificateKeyPair> {
    if (external !== null) {
      if (!external.fromFiles) return { certificate: external.certificate, key: external.key };
      try {
        const [certificate, key] = await Promise.all([
          readFile(external.certificate, 'utf8'),
          readFile(external.key, 'utf8'),
        ]);
        return { certificate, key };
      } catch {
        throw new Error('Could not read ORCH_RUNNER_CA_CERT_FILE or ORCH_RUNNER_CA_KEY_FILE');
      }
    }

    const keys = this.config.environmentKeys;
    const current = keys.current;
    if (current === null) {
      throw new Error('Runner TLS requires ORCH_ENVIRONMENT_KEY or a supplied runner CA');
    }
    return this.db.transaction().execute(async (tx) => {
      // Serialize first boot of any number of replicas, including an empty table.
      await sql`select pg_advisory_xact_lock(hashtext('runner_ca'))`.execute(tx);
      const stored = await tx.selectFrom('runner_ca').selectAll().executeTakeFirst();
      if (stored === undefined) {
        const ca = await generateRunnerCa();
        const sealed = sealFor('runner_ca', current, CA_AAD, ca.key);
        await tx
          .insertInto('runner_ca')
          .values({
            singleton: true,
            certificate: ca.certificate,
            key_id: sealed.keyId,
            sealed: sealed.sealed,
          })
          .execute();
        return ca;
      }
      const key = openFor('runner_ca', keys, CA_AAD, {
        keyId: stored.key_id,
        sealed: stored.sealed,
      });
      if (stored.key_id !== current.id) {
        const sealed = sealFor('runner_ca', current, CA_AAD, key);
        await tx
          .updateTable('runner_ca')
          .set({ key_id: sealed.keyId, sealed: sealed.sealed })
          .where('singleton', '=', true)
          .execute();
      }
      return { certificate: stored.certificate, key };
    });
  }
}

function isIpv6(host: string): boolean {
  return host.includes(':') && !host.startsWith('[');
}
