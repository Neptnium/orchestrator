import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, rootCertificates, setDefaultCACertificates } from 'node:tls';
import { expect, it, vi } from 'vitest';
import { configureRunnerTls } from './runner-tls.js';

vi.mock('node:tls', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:tls')>();
  return {
    ...actual,
    getCACertificates: vi.fn(actual.getCACertificates),
    setDefaultCACertificates: vi.fn<typeof actual.setDefaultCACertificates>(),
  };
});

it('preserves Node, system and image roots in the runner child-process trust bundle', () => {
  const [nodeRoot, systemRoot, imageRoot, runnerRoot] = rootCertificates;
  if (!nodeRoot || !systemRoot || !imageRoot || !runnerRoot) throw new Error('test needs four CAs');
  vi.mocked(getCACertificates).mockImplementation((store) =>
    store === 'system' ? [systemRoot, nodeRoot] : [nodeRoot],
  );

  const imageDir = mkdtempSync(join(tmpdir(), 'runner-image-ca-test-'));
  const imageBundle = join(imageDir, 'ca.pem');
  writeFileSync(
    imageBundle,
    `# Private CA bundle\n${imageRoot}\n${nodeRoot.replaceAll('\n', '\r\n')}\n`,
  );
  vi.stubEnv('TMPDIR', imageDir);
  vi.stubEnv('SSL_CERT_FILE', imageBundle);
  vi.stubEnv('NODE_EXTRA_CA_CERTS', undefined);
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', undefined);

  try {
    configureRunnerTls(runnerRoot);
    const childBundle = process.env.SSL_CERT_FILE ?? '';
    expect(childBundle).not.toBe(imageBundle);
    expect(process.env.NODE_EXTRA_CA_CERTS).toBe(childBundle);
    const contents = readFileSync(childBundle, 'utf8');
    for (const root of [nodeRoot, systemRoot, imageRoot, runnerRoot]) {
      expect(contents.includes(root.trim())).toBe(true);
    }
    expect(contents.match(/-----BEGIN CERTIFICATE-----/g)).toHaveLength(4);
    expect(setDefaultCACertificates).toHaveBeenCalledWith([nodeRoot, runnerRoot]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(imageDir, { force: true, recursive: true });
  }
});
