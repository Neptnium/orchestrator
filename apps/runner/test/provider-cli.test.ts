import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { SecretRedactor } from '@app/protocol';
import { expect, inject, it } from 'vitest';
import {
  executeProviderCli,
  isProviderCliManagementCommand,
  providerCliEnvironment,
} from '../src/tools/provider-cli.js';

it.each(['gh', 'glab'])('loads the %s wrapper from the bundled tools', async (cli) => {
  const run = promisify(execFile);
  await expect(run(process.execPath, [inject('toolsPath'), cli, 'auth'])).rejects.toMatchObject({
    code: 1,
    stderr: `${cli}: the runner supplies temporary credentials. Use the CLI inside a session checkout.\n`,
  });
});

it('allows management words used as arguments to ordinary provider commands', () => {
  expect(isProviderCliManagementCommand(['issue', 'list', '--label', 'config'])).toBe(false);
  expect(isProviderCliManagementCommand(['--repo', 'acme/back', 'issue', 'view', 'token'])).toBe(
    false,
  );
  expect(isProviderCliManagementCommand(['help', 'auth'])).toBe(false);
});

it('blocks management commands even after leading flags and their values', () => {
  for (const command of ['auth', 'config', 'token', 'alias', 'extension', 'extensions']) {
    expect(isProviderCliManagementCommand([command, 'list'])).toBe(true);
    expect(isProviderCliManagementCommand(['-R', 'acme/back', '--', command, 'list'])).toBe(true);
  }
});

it('reports a missing binary as a launch failure', async () => {
  const binary = join(tmpdir(), randomUUID(), 'glab');
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  const code = await executeProviderCli(
    binary,
    ['--version'],
    {},
    new SecretRedactor(),
    output,
    output,
  );
  expect(code).toBe(1);
  expect(chunks.join('')).toContain(`Could not start ${binary}: binary not found.`);
});

it.each([
  ['gh', 'github.com', 'GH_TOKEN'],
  ['gh', 'github.example', 'GH_ENTERPRISE_TOKEN'],
  ['glab', 'gitlab.example', 'GITLAB_TOKEN'],
] as const)(
  'scopes %s credentials to %s and redacts both output streams',
  async (cli, host, key) => {
    const token = 'synthetic-provider-token';
    const environment = providerCliEnvironment(cli, host, 'acme/back', '/tmp/cli-config', token);
    expect(environment[key]).toBe(token);
    expect(Object.values(environment)).toContain(host);
    const redact = new SecretRedactor();
    redact.add(token);
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk.toString());
        done();
      },
    });
    const code = await executeProviderCli(
      process.execPath,
      [
        '-e',
        `
    const token = process.env[${JSON.stringify(key)}];
    process.stdout.write(token.slice(0, 10));
    setTimeout(() => { process.stdout.write(token.slice(10)); process.stderr.write(token); }, 10);
  `,
      ],
      environment,
      redact,
      stream,
      stream,
    );
    expect(code).toBe(0);
    expect(chunks.join('')).toBe('[redacted][redacted]');
    expect(process.env[key]).not.toBe(token);
  },
);
