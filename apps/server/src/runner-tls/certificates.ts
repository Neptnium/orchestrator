import { execFile } from 'node:child_process';
import { createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const DAY_MS = 86_400_000;

/** A PEM certificate and its private signing key. */
export interface CertificateKeyPair {
  certificate: string;
  key: string;
}

async function openssl(dir: string, args: string[]): Promise<void> {
  try {
    await exec('openssl', args, { cwd: dir, timeout: 15_000 });
  } catch {
    // OpenSSL errors can include the contents or paths of key material.
    throw new Error('OpenSSL failed to issue a runner TLS certificate');
  }
}

async function temporaryDirectory<T>(work: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'runner-tls-'));
  try {
    return await work(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function serial(): string {
  return `0x${randomBytes(16).toString('hex')}`;
}

/**
 * Generates the installation's self-signed internal CA.
 *
 * @returns A public PEM certificate and a private PEM signing key.
 * @throws Error if OpenSSL fails.
 */
export async function generateRunnerCa(): Promise<CertificateKeyPair> {
  return temporaryDirectory(async (dir) => {
    await writeFile(
      join(dir, 'ca.cnf'),
      '[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = ca\n' +
        '[dn]\nCN = Internal Runner CA\n[ca]\nbasicConstraints = critical,CA:TRUE,pathlen:0\n' +
        'keyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n',
    );
    await openssl(dir, [
      'req',
      '-new',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-sha256',
      '-days',
      '3650',
      '-set_serial',
      serial(),
      '-config',
      'ca.cnf',
      '-keyout',
      'ca.key',
      '-out',
      'ca.pem',
    ]);
    return {
      certificate: await readFile(join(dir, 'ca.pem'), 'utf8'),
      key: await readFile(join(dir, 'ca.key'), 'utf8'),
    };
  });
}

/**
 * Signs a short-lived server certificate with a DNS or IP subject alternative name.
 *
 * @param ca - Installation's trusted CA.
 * @param host - Validated DNS hostname or IP address from the advertised runner URL.
 * @returns A new leaf certificate and a new private key.
 * @throws Error if the CA cannot sign or OpenSSL fails.
 */
export async function issueRunnerCertificate(
  ca: CertificateKeyPair,
  host: string,
): Promise<CertificateKeyPair> {
  let days: number;
  try {
    const cert = new X509Certificate(ca.certificate);
    days = Math.min(90, Math.floor((cert.validToDate.getTime() - Date.now()) / DAY_MS));
    if (
      !cert.ca ||
      !cert.checkIssued(cert) ||
      !cert.verify(cert.publicKey) ||
      !cert.checkPrivateKey(createPrivateKey(ca.key)) ||
      Date.now() < cert.validFromDate.getTime() ||
      days < 1
    ) {
      throw new Error();
    }
  } catch {
    throw new Error(
      'Runner CA requires a valid self-signed CA certificate and matching private key',
    );
  }
  return temporaryDirectory(async (dir) => {
    await writeFile(join(dir, 'ca.key'), ca.key, { mode: 0o600 });
    await writeFile(join(dir, 'ca.pem'), ca.certificate);
    await writeFile(
      join(dir, 'leaf.cnf'),
      '[req]\nprompt = no\ndistinguished_name = dn\n[dn]\nCN = Runner listener\n' +
        '[server]\nbasicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature\n' +
        `extendedKeyUsage = serverAuth\nsubjectAltName = ${isIP(host) === 0 ? 'DNS' : 'IP'}:${host}\n` +
        'subjectKeyIdentifier = hash\nauthorityKeyIdentifier = keyid,issuer\n',
    );
    await openssl(dir, [
      'req',
      '-new',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-config',
      'leaf.cnf',
      '-keyout',
      'leaf.key',
      '-out',
      'leaf.csr',
    ]);
    await openssl(dir, [
      'x509',
      '-req',
      '-in',
      'leaf.csr',
      '-CA',
      'ca.pem',
      '-CAkey',
      'ca.key',
      '-set_serial',
      serial(),
      '-days',
      String(days),
      '-sha256',
      '-extfile',
      'leaf.cnf',
      '-extensions',
      'server',
      '-out',
      'leaf.pem',
    ]);
    return {
      certificate: await readFile(join(dir, 'leaf.pem'), 'utf8'),
      key: await readFile(join(dir, 'leaf.key'), 'utf8'),
    };
  });
}
