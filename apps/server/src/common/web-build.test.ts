import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEB_BUILD_HEADER, WEB_BUILD_ID_FILE } from '@app/protocol';
import type { Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readWebBuildId, webBuildHeader } from './web-build.js';

const dirs: string[] = [];

async function webDist(content?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'orch-web-build-'));
  dirs.push(dir);
  if (content !== undefined) await writeFile(join(dir, WEB_BUILD_ID_FILE), content);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('readWebBuildId', () => {
  it('reads the id the web build wrote, without its line end', async () => {
    expect(readWebBuildId(await webDist('mkz1x2-0a1b2c3d\n'))).toBe('mkz1x2-0a1b2c3d');
  });

  it('answers null without a built web app or with a file that is not an id', async () => {
    expect(readWebBuildId(await webDist())).toBeNull();
    expect(readWebBuildId(join(tmpdir(), 'orch-no-such-web-dist'))).toBeNull();
    expect(readWebBuildId(await webDist('not an id: /home/build'))).toBeNull();
    expect(readWebBuildId(await webDist(''))).toBeNull();
  });
});

describe('webBuildHeader', () => {
  function run(buildId: string | null, path: string) {
    const setHeader = vi.fn();
    const next = vi.fn<() => void>();
    webBuildHeader(buildId)({ path } as Request, { setHeader } as unknown as Response, next);
    expect(next).toHaveBeenCalledOnce();
    return setHeader;
  }

  it('sets the header on API answers only', () => {
    expect(run('b1', '/api/auth/me')).toHaveBeenCalledWith(WEB_BUILD_HEADER, 'b1');
    expect(run('b1', '/api')).toHaveBeenCalledWith(WEB_BUILD_HEADER, 'b1');
    expect(run('b1', '/settings/agents')).not.toHaveBeenCalled();
    expect(run('b1', '/apiary')).not.toHaveBeenCalled();
  });

  it('sends nothing without an id', () => {
    expect(run(null, '/api/auth/me')).not.toHaveBeenCalled();
  });
});
