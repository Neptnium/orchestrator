import { X509Certificate } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { RUNNER_CA_CERT_ENV } from '@app/protocol';

/**
 * Reads and validates the public CA provisioned with the runner's URL.
 *
 * @param env - Sandbox environment.
 * @param serverUrl - Normalized HTTP(S) or WebSocket URL.
 * @returns A public PEM certificate, or undefined for a runner without the internal CA.
 * @throws Error if a supplied CA is invalid or its URL would use plaintext.
 */
export function readRunnerCa(env: NodeJS.ProcessEnv, serverUrl: string): string | undefined {
  const pem = env[RUNNER_CA_CERT_ENV];
  if (!pem) return undefined;
  if (!/^(wss|https):/.test(serverUrl)) {
    throw new Error(`${RUNNER_CA_CERT_ENV} requires a wss:// or https:// ORCH_SERVER_URL`);
  }
  try {
    const certificate = new X509Certificate(pem);
    if (!certificate.ca) throw new Error();
    return certificate.toString();
  } catch {
    throw new Error(`${RUNNER_CA_CERT_ENV} must be a PEM CA certificate`);
  }
}

/**
 * Adds the installation CA to runner TLS trust before any requests, and
 * exports a trust bundle for the child processes that call the model gateway.
 *
 * @param certificate - The public PEM certificate, when provisioned.
 * @throws Error if TLS verification is disabled or the trust bundle cannot be written.
 */
export function configureRunnerTls(certificate: string | undefined): void {
  if (certificate === undefined) return;
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw new Error('Runner TLS requires certificate verification');
  }

  const trusted = [...getCACertificates('default'), certificate];
  const dir = mkdtempSync(join(tmpdir(), 'runner-ca-'));
  const bundle = join(dir, 'ca.pem');
  process.once('exit', () => {
    rmSync(dir, { force: true, recursive: true });
  });
  writeFileSync(bundle, trusted.map((pem) => pem.trimEnd()).join('\n') + '\n');

  // Node's fetch and ws both use Node TLS. The extra CA file is only read
  // on startup, so the current process also needs the TLS API.
  setDefaultCACertificates(trusted);
  process.env.NODE_EXTRA_CA_CERTS = bundle;
  process.env.SSL_CERT_FILE = bundle;
}
