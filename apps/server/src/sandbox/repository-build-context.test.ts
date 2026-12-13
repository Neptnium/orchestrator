import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { SourceControlRegistry } from '../source-control/source-control-registry.js';
import { RepositoryBuildContext, validateSandboxDockerfile } from './repository-build-context.js';

const { exec, lookup } = vi.hoisted(() => ({ exec: vi.fn(), lookup: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  return { ...original, execFile: Object.assign(vi.fn(), { [promisify.custom]: exec }) };
});
vi.mock('node:dns/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:dns/promises')>()),
  lookup,
}));

const BASE = 'orch-sandbox:local';

describe('sandbox Dockerfile validation', () => {
  it('accepts a single stage with local files and multiline commands', () => {
    const content = `# Project tools\r\nfrom ${BASE}\r\nCOPY ["tool.sh", "/usr/local/bin/"]\r\nUSER root\r\nRUN apt-get update \\\r\n  && apt-get install -y cmake\r\nUSER agent\r\n`;
    expect(() => {
      validateSandboxDockerfile(content, BASE);
    }).not.toThrow();
  });

  it.each([
    ['alternate base', 'FROM other:latest'],
    ['second stage', `FROM ${BASE}\nFROM other:latest`],
    ['second stage after a literal backslash', `FROM ${BASE}\nRUN echo \\\\\nFROM other:latest`],
    ['external copy', `FROM ${BASE}\nCOPY --from=elsewhere /a /b`],
    ['remote add', `FROM ${BASE}\nADD https://example.test/a /a`],
    ['parser escape', `# escape=` + '`' + `\nFROM ${BASE}`],
    ['parser frontend', `#syntax=example.test/fake:1\nFROM ${BASE}`],
    ['volume declaration', `FROM ${BASE}\nVOLUME /data`],
  ])('refuses %s', (_name, content) => {
    expect(() => {
      validateSandboxDockerfile(content, BASE);
    }).toThrow();
  });
});

describe('repository build context fetch', () => {
  it('fetches a GitLab browser URL through its .git endpoint without following redirects', async () => {
    lookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
    const browserUrl = 'https://gitlab.example.test/group/project';
    const archive = Buffer.from('fake archive');
    exec.mockImplementation(
      (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
        if (file === 'tar') {
          return Object.assign(Promise.resolve({ stdout: `FROM ${BASE}\n` }), {
            child: { stdin: new PassThrough() },
          });
        }
        if (args[0] === 'fetch') {
          expect(Object.values(options.env ?? {})).toContain('false');
          expect(Object.values(options.env ?? {})).toContain(
            'gitlab.example.test:443:93.184.216.34',
          );
          if (!args.includes(`${browserUrl}.git`)) {
            return Promise.reject(new Error('301 Moved Permanently'));
          }
        }
        return Promise.resolve({ stdout: archive });
      },
    );
    const useRepository = vi.fn().mockRejectedValue(new Error('No source control connection'));
    const repository = new RepositoryBuildContext({
      useRepository,
    } as unknown as SourceControlRegistry);
    await expect(
      repository.read(
        browserUrl,
        'organization',
        'main',
        'Dockerfile',
        BASE,
        new AbortController().signal,
      ),
    ).resolves.toBe(archive);
    expect(useRepository).not.toHaveBeenCalled();
  });
});
