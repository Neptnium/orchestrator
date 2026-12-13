import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JsonLogger } from '../common/logger.js';
import { NO_ENVIRONMENT_KEYS, readEnvironmentKeys } from './environment-cipher.js';
import {
  MISSING_ENVIRONMENT_KEY_WARNING,
  warnWithoutEnvironmentKey,
} from './environment-key-notice.js';

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Captures what the server logger writes.
 *
 * @returns The lines written so far (read after the call under test).
 */
function captureStdout(): string[] {
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  return lines;
}

describe('start-up warning without ORCH_ENVIRONMENT_KEY', () => {
  it('writes one warning line naming what is off and where the key goes', () => {
    const lines = captureStdout();
    expect(
      warnWithoutEnvironmentKey(NO_ENVIRONMENT_KEYS, new JsonLogger('info', 'environment')),
    ).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.endsWith('\n')).toBe(true);
    expect(lines[0]?.trimEnd()).not.toContain('\n');
    const line = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
    expect(line).toMatchObject({
      level: 'warn',
      scope: 'environment',
      msg: MISSING_ENVIRONMENT_KEY_WARNING,
    });
    for (const part of [
      'no ORCH_ENVIRONMENT_KEY',
      'project environment values',
      'source control connections (GitHub, GitLab)',
      'On an installation that stored them before, set the key it used: a new key cannot open them',
      'For a first setup, set it to the output of "openssl rand -base64 32"',
      'ORCH_SECRETS_FILE, default .env.secrets at the repository root',
      'deploy/compose/.env does not reach the server',
      'docker compose -f deploy/compose/docker-compose.yml up -d',
      'Back the key up',
      'README.md, "Encryption key"',
    ]) {
      expect(MISSING_ENVIRONMENT_KEY_WARNING).toContain(part);
    }
  });

  it('is shown even at the warn level, and not with a key', () => {
    const warn = vi.fn();
    expect(warnWithoutEnvironmentKey(NO_ENVIRONMENT_KEYS, { warn })).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);

    const lines = captureStdout();
    warnWithoutEnvironmentKey(NO_ENVIRONMENT_KEYS, new JsonLogger('warn'));
    expect(lines).toHaveLength(1);

    const text = randomBytes(32).toString('base64');
    const keys = readEnvironmentKeys(text, undefined);
    warn.mockClear();
    expect(warnWithoutEnvironmentKey(keys, { warn })).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });
});
