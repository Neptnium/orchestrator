import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  NO_ENVIRONMENT_KEYS,
  openValue,
  parseEnvironmentKey,
  readEnvironmentKeys,
  SealedValueError,
  sealValue,
} from './environment-cipher.js';

const keyText = (): string => randomBytes(32).toString('base64');
const SECRET = 'ghp_a-very-secret-value-0123456789';

describe('environment keys', () => {
  it('reads a base64 or base64url key of 32 bytes and gives it a stable id', () => {
    const raw = randomBytes(32);
    const standard = parseEnvironmentKey(raw.toString('base64'));
    const url = parseEnvironmentKey(raw.toString('base64url'));
    expect(standard.id).toMatch(/^[0-9a-f]{16}$/);
    expect(url.id).toBe(standard.id);
    expect(parseEnvironmentKey(raw.toString('base64')).aesKey.equals(standard.aesKey)).toBe(true);
    // The configured key is never used directly.
    expect(standard.aesKey.equals(raw)).toBe(false);
  });

  it('refuses a key of another size without quoting it', () => {
    for (const text of [randomBytes(16).toString('base64'), 'not a key', '']) {
      let message = '';
      try {
        parseEnvironmentKey(text);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('32 random bytes');
      if (text !== '') expect(message).not.toContain(text);
    }
  });

  it('names the variable at fault and never the key', () => {
    const bad = randomBytes(31).toString('base64');
    expect(() => readEnvironmentKeys(bad, undefined)).toThrow(/^ORCH_ENVIRONMENT_KEY: /);
    expect(() => readEnvironmentKeys(keyText(), `${keyText()},${bad}`)).toThrow(
      /^ORCH_ENVIRONMENT_PREVIOUS_KEYS: /,
    );
    try {
      readEnvironmentKeys(bad, undefined);
    } catch (error) {
      expect((error as Error).message).not.toContain(bad);
    }
  });

  it('refuses former keys without a current one', () => {
    expect(() => readEnvironmentKeys(undefined, keyText())).toThrow(/set ORCH_ENVIRONMENT_KEY/);
  });

  it('has no key by default, and drops a former key equal to the current one', () => {
    expect(readEnvironmentKeys(undefined, undefined)).toEqual(NO_ENVIRONMENT_KEYS);
    const current = keyText();
    const previous = keyText();
    const keys = readEnvironmentKeys(current, ` ${current} , ${previous} `);
    expect(keys.previous.map((key) => key.id)).toEqual([parseEnvironmentKey(previous).id]);
    expect(keys.texts).toEqual([current, current, previous]);
  });
});

describe('sealed values', () => {
  const keys = readEnvironmentKeys(keyText(), undefined);
  const key = keys.current;
  if (key === null) throw new Error('no key');
  const projectId = randomUUID();

  it('round-trips a value, and never stores it in clear', () => {
    const sealed = sealValue(key, projectId, 'TOKEN', SECRET);
    expect(sealed.keyId).toBe(key.id);
    expect(sealed.sealed.includes(Buffer.from(SECRET))).toBe(false);
    expect(openValue(keys, projectId, 'TOKEN', sealed)).toBe(SECRET);
  });

  it('uses a new nonce for every seal', () => {
    const first = sealValue(key, projectId, 'TOKEN', SECRET);
    const second = sealValue(key, projectId, 'TOKEN', SECRET);
    expect(first.sealed.equals(second.sealed)).toBe(false);
  });

  it('round-trips multi-line and non-ASCII values', () => {
    const value = '-----BEGIN KEY-----\nlïne 2 😀\r\n-----END KEY-----';
    expect(openValue(keys, projectId, 'PEM', sealValue(key, projectId, 'PEM', value))).toBe(value);
  });

  it('refuses a value moved to another variable or project', () => {
    const sealed = sealValue(key, projectId, 'TOKEN', SECRET);
    expect(() => openValue(keys, projectId, 'OTHER', sealed)).toThrow(SealedValueError);
    expect(() => openValue(keys, randomUUID(), 'TOKEN', sealed)).toThrow(SealedValueError);
  });

  it('refuses a damaged envelope', () => {
    const sealed = sealValue(key, projectId, 'TOKEN', SECRET);
    const damaged = Buffer.from(sealed.sealed);
    damaged[damaged.length - 1] = (damaged[damaged.length - 1] ?? 0) ^ 1;
    expect(() => openValue(keys, projectId, 'TOKEN', { ...sealed, sealed: damaged })).toThrow(
      SealedValueError,
    );
    expect(() =>
      openValue(keys, projectId, 'TOKEN', { ...sealed, sealed: sealed.sealed.subarray(0, 10) }),
    ).toThrow(SealedValueError);
  });

  it('cannot open with a wrong key, and says so without the value', () => {
    const sealed = sealValue(key, projectId, 'TOKEN', SECRET);
    const other = readEnvironmentKeys(keyText(), undefined);
    let message = '';
    try {
      openValue(other, projectId, 'TOKEN', sealed);
    } catch (error) {
      expect(error).toBeInstanceOf(SealedValueError);
      message = (error as Error).message;
    }
    expect(message).toBe('The value was sealed with a key this server does not have');
    // Same key id, wrong key bytes (forged id): authentication fails.
    const forged = { ...sealed, keyId: other.current?.id ?? '' };
    expect(() => openValue(other, projectId, 'TOKEN', forged)).toThrow(SealedValueError);
  });

  it('opens with a former key after a rotation', () => {
    const oldText = keyText();
    const old = readEnvironmentKeys(oldText, undefined);
    const sealed = sealValue(old.current ?? key, projectId, 'TOKEN', SECRET);
    const rotated = readEnvironmentKeys(keyText(), oldText);
    expect(openValue(rotated, projectId, 'TOKEN', sealed)).toBe(SECRET);
  });
});
