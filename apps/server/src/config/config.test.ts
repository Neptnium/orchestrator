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

  it('lists every invalid variable', () => {
    expect(() => loadConfig({ ORCH_ADMIN_PASSWORD: 'short' })).toThrow(
      /ORCH_DATABASE_URL.*ORCH_ADMIN_EMAIL.*ORCH_ADMIN_PASSWORD/,
    );
  });
});
