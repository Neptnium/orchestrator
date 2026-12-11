import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const base = {
  ORCH_DATABASE_URL: 'postgres://x',
  ORCH_ADMIN_EMAIL: 'Admin@Example.com',
  ORCH_ADMIN_PASSWORD: 'long-enough',
};

describe('config', () => {
  it('applies defaults and normalises the admin email', () => {
    const config = loadConfig(base);
    expect(config.listenPort).toBe(3000);
    expect(config.admin.email).toBe('admin@example.com');
    expect(config.sandbox.memoryBytes).toBe(2048 * 1024 * 1024);
    expect(config.sandbox.runnerEnv).toEqual({ ORCH_LOG_LEVEL: 'info' });
  });

  it('passes the fake speed to runners', () => {
    expect(loadConfig({ ...base, ORCH_FAKE_SPEED: '0.1' }).sandbox.runnerEnv.ORCH_FAKE_SPEED).toBe(
      '0.1',
    );
  });

  it('F16: normalises the public HTTP origin and allows the setting to be empty', () => {
    expect(loadConfig({ ...base, ORCH_PUBLIC_ORIGIN: 'https://APP.example:443/' })).toMatchObject({
      publicOrigin: 'https://app.example',
    });
    expect(loadConfig({ ...base, ORCH_PUBLIC_ORIGIN: '' })).toMatchObject({ publicOrigin: null });
  });

  it.each([
    'null',
    'ftp://app.example',
    'https://app.example/path',
    'https://app.example/?',
    'https://user@app.example',
    'https://app.example,https://other.example',
  ])('F16: rejects a public origin of %s', (origin) => {
    expect(() => loadConfig({ ...base, ORCH_PUBLIC_ORIGIN: origin })).toThrow(/ORCH_PUBLIC_ORIGIN/);
  });

  it('F14: passes configured agent deadlines to sandbox runners', () => {
    const deadlines = {
      ORCH_AGENT_STARTUP_TIMEOUT_MS: '45000',
      ORCH_AGENT_CANCEL_GRACE_MS: '3500',
      ORCH_AGENT_DETACH_GRACE_MS: '1250',
      ORCH_AGENT_STOP_GRACE_MS: '4500',
    };
    expect(loadConfig({ ...base, ...deadlines }).sandbox.runnerEnv).toEqual({
      ORCH_LOG_LEVEL: 'info',
      ...deadlines,
    });
  });

  it('F14: leaves time to drain a default Compose runner before stopping its sandbox', () => {
    const example = parseEnv(
      readFileSync(new URL('../../../../deploy/compose/.env.example', import.meta.url), 'utf8'),
    );
    const detachBudgetMs =
      Number(example.ORCH_AGENT_DETACH_GRACE_MS) + Number(example.ORCH_AGENT_STOP_GRACE_MS);
    expect(detachBudgetMs).toBeLessThan(loadConfig(base).sandbox.stopTimeoutSeconds * 1000);
  });

  it('lists every invalid variable', () => {
    expect(() => loadConfig({ ORCH_ADMIN_PASSWORD: 'short' })).toThrow(
      /ORCH_DATABASE_URL.*ORCH_ADMIN_EMAIL.*ORCH_ADMIN_PASSWORD/,
    );
  });
});
