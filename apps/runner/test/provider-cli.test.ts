import { Writable } from 'node:stream';
import { SecretRedactor } from '@app/protocol';
import { expect, it } from 'vitest';
import { executeProviderCli, providerCliEnvironment } from '../src/tools/provider-cli.js';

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
