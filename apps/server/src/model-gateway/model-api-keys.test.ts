import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  openFor,
  readEnvironmentKeys,
  SealedValueError,
} from '../environment/environment-cipher.js';
import { openModelApiKey, sealModelApiKey } from './model-api-keys.service.js';

// Dummy values: real credentials are never used in tests.
const API_KEY = 'dummy-api-key-for-tests';
const USER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec1';
const OTHER = '0190c6b2-7e3a-7cc1-9d3e-3b4f6a1d2ec2';

describe('model API keys at rest', () => {
  it('open for their own user and API only, under their own derived key', () => {
    const keys = readEnvironmentKeys(randomBytes(32).toString('base64'), undefined);
    const current = keys.current;
    if (current === null) throw new Error('no key');
    expect(current.modelApiKeysKey.equals(current.aesKey)).toBe(false);
    expect(current.modelApiKeysKey.equals(current.sourceControlKey)).toBe(false);

    const sealed = sealModelApiKey(current, USER, 'anthropic', API_KEY);
    expect(sealed.sealed.toString('latin1')).not.toContain(API_KEY);
    expect(openModelApiKey(keys, USER, 'anthropic', sealed)).toBe(API_KEY);
    // Moved to another row, or opened as another kind of secret.
    expect(() => openModelApiKey(keys, OTHER, 'anthropic', sealed)).toThrow(SealedValueError);
    expect(() => openModelApiKey(keys, USER, 'openai', sealed)).toThrow(SealedValueError);
    expect(() => openFor('environment', keys, `${USER}\0anthropic`, sealed)).toThrow(
      SealedValueError,
    );

    // After a rotation, the former key still opens it.
    const rotated = readEnvironmentKeys(randomBytes(32).toString('base64'), keys.texts.join(','));
    expect(openModelApiKey(rotated, USER, 'anthropic', sealed)).toBe(API_KEY);
  });
});
