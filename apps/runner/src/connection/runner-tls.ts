import { X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { RUNNER_CA_CERT_ENV } from '@app/protocol';

/** Variables that carry the public trust bundle to sandbox child processes. */
export const CHILD_TLS_ENV_NAMES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'] as const;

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
  // Shell tools need the image's TLS trust as well as Node's and the runner CA.
  const childTrusted = new Set(
    [
      ...getCACertificates('system'),
      ...trusted,
      ...configuredCertificates(process.env.SSL_CERT_FILE),
    ].map((pem) => pem.trim().replaceAll('\r\n', '\n')),
  );
  const dir = mkdtempSync(join(tmpdir(), 'runner-ca-'));
  const bundle = join(dir, 'ca.pem');
  process.once('exit', () => {
    rmSync(dir, { force: true, recursive: true });
  });
  writeFileSync(bundle, [...childTrusted].join('\n') + '\n');

  // Node's fetch and ws both use Node TLS. The extra CA file is only read
  // on startup, so the current process also needs the TLS API.
  setDefaultCACertificates(trusted);
  for (const name of CHILD_TLS_ENV_NAMES) process.env[name] = bundle;
}

function configuredCertificates(file: string | undefined): string[] {
  if (!file) return [];
  try {
    return (
      readFileSync(file, 'utf8').match(
        /-----BEGIN ((?:TRUSTED |X509 )?CERTIFICATE)-----[\s\S]*?-----END \1-----/g,
      ) ?? []
    );
  } catch {
    // An unreadable override has no certificates to carry into the new bundle.
    return [];
  }
}
