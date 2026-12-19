import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_AUTH_EXPIRED, AGENT_HOME_ENV, SHARED_AGENT_HOME_FILE_ENV } from '@app/protocol';
import { expect, it, vi } from 'vitest';
import type { DriverEvent } from '../src/drivers/agent-driver.js';
import { FakeAgentDriver } from '../src/drivers/fake-agent-driver.js';
import { refreshSharedAgentHome } from '../src/environment/agent-credential.js';
import { createLogger } from '../src/log.js';
import { DriverReattach } from '../src/session/driver-reattach.js';

it('emits the fake credential error and refreshes the driver once before the next turn', async () => {
  const reattach = new DriverReattach();
  const restart = vi.fn(() => Promise.resolve(true));
  await reattach.beforeTurn(restart);
  expect(restart).not.toHaveBeenCalled();
  const agent = await new FakeAgentDriver(0).startSession({
    sessionId: 'recovery',
    workdir: '.',
    log: createLogger('silent'),
  });
  const emitted = vi.fn((event: DriverEvent) => {
    if (event.type === 'agent.error') reattach.observe(event);
  });
  try {
    expect(
      await agent.runTurn({
        turnId: 'failed',
        text: '[fake:auth-expired]',
        signal: new AbortController().signal,
        emit: emitted,
        requestPermission: vi.fn(),
      }),
    ).toEqual({ stopReason: 'error', usage: null });
    expect(emitted).toHaveBeenCalledExactlyOnceWith({
      type: 'agent.error',
      payload: {
        turnId: 'failed',
        message: 'The fake agent sign-in expired',
        code: AGENT_AUTH_EXPIRED,
        fatal: false,
      },
    });
    await reattach.beforeTurn(restart);
    await reattach.beforeTurn(restart);
    expect(restart).toHaveBeenCalledTimes(1);
  } finally {
    await agent.close();
  }
});

it('refreshes the private copy of a shared login without writing to the mounted home', async () => {
  const root = await mkdtemp(join(tmpdir(), 'shared-login-fixture-'));
  const volume = join(root, 'mount');
  const destination = join(root, 'copy');
  const source = join(volume, 'auth.json');
  const target = join(destination, 'auth.json');
  const env = { [AGENT_HOME_ENV]: volume, [SHARED_AGENT_HOME_FILE_ENV]: 'auth.json' };
  try {
    await mkdir(volume);
    await mkdir(destination);
    await writeFile(source, 'updated sample');
    await writeFile(target, 'stale sample');
    await refreshSharedAgentHome(destination, env);
    expect(await readFile(target, 'utf8')).toBe('updated sample');
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect(await readFile(source, 'utf8')).toBe('updated sample');
    await rm(source);
    await symlink(target, source);
    await expect(refreshSharedAgentHome(destination, env)).rejects.toMatchObject({ code: 'ELOOP' });
    expect(await readFile(target, 'utf8')).toBe('updated sample');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
