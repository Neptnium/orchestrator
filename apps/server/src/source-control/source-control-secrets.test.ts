import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  NO_ENVIRONMENT_KEYS,
  openFor,
  openValue,
  readEnvironmentKeys,
  SealedValueError,
  sealFor,
  sealValue,
} from '../environment/environment-cipher.js';
import {
  openConnectionSecret,
  sealConnectionSecret,
  secretRedactionParts,
  unreadableSecretStatus,
} from './source-control-secrets.js';

const keyText = (): string => randomBytes(32).toString('base64');
const PEM = [
  '-----BEGIN RSA PRIVATE KEY-----',
  'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun',
  'VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK',
  '-----END RSA PRIVATE KEY-----',
  '',
].join('\n');

describe('source control secrets', () => {
  const keys = readEnvironmentKeys(keyText(), undefined);
  const key = keys.current;
  if (key === null) throw new Error('no key');

  it('derives a key of their own, distinct from the environment values key', () => {
    expect(key.sourceControlKey.equals(key.aesKey)).toBe(false);
    const sealed = sealFor('source_control', key, 'x\0y', 'secret value');
    expect(() => openFor('environment', keys, 'x\0y', sealed)).toThrow(SealedValueError);
    expect(openFor('source_control', keys, 'x\0y', sealed)).toBe('secret value');
  });

  it('round-trips a secret of a connection and never stores it in clear', () => {
    const id = randomUUID();
    const sealed = sealConnectionSecret(key, id, 'private_key', PEM);
    expect(sealed.keyId).toBe(key.id);
    expect(sealed.sealed.includes(Buffer.from('MIIEowIBAAKCAQEA'))).toBe(false);
    expect(openConnectionSecret(keys, id, 'private_key', sealed)).toBe(PEM);
  });

  it('refuses a secret moved to another connection or name', () => {
    const id = randomUUID();
    const sealed = sealConnectionSecret(key, id, 'private_key', 'a-secret-of-some-length');
    expect(() => openConnectionSecret(keys, randomUUID(), 'private_key', sealed)).toThrow(
      SealedValueError,
    );
    expect(() => openConnectionSecret(keys, id, 'webhook_secret', sealed)).toThrow(
      SealedValueError,
    );
  });

  it('cannot be opened as an environment value of the same place', () => {
    const id = randomUUID();
    const sealed = sealConnectionSecret(key, id, 'NAME', 'a-secret-of-some-length');
    expect(() => openValue(keys, id, 'NAME', sealed)).toThrow(SealedValueError);
    const value = sealValue(key, id, 'NAME', 'a-secret-of-some-length');
    expect(() => openConnectionSecret(keys, id, 'NAME', value)).toThrow(SealedValueError);
  });

  it('opens with a former key after a rotation', () => {
    const former = keyText();
    const before = readEnvironmentKeys(former, undefined);
    const id = randomUUID();
    if (before.current === null) throw new Error('no key');
    const sealed = sealConnectionSecret(before.current, id, 'client_secret', 'abcdefgh12345678');
    const after = readEnvironmentKeys(keyText(), former);
    expect(openConnectionSecret(after, id, 'client_secret', sealed)).toBe('abcdefgh12345678');
  });

  it('registers a PEM key whole and line by line, without its armour', () => {
    const parts = secretRedactionParts(PEM);
    expect(parts).toContain(PEM);
    expect(parts).toContain(PEM.trim());
    expect(parts).toContain('MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun');
    expect(parts.slice(2).some((part) => part.startsWith('-----'))).toBe(false);
    expect(secretRedactionParts('one-line-secret')).toEqual(['one-line-secret', 'one-line-secret']);
  });
});

describe('a secret that does not open', () => {
  const keyText = (): string => randomBytes(32).toString('base64');
  const connectionId = randomUUID();

  it('is key_unavailable when no key of the server sealed it, secret_damaged when the right key does not authenticate it', () => {
    const sealer = readEnvironmentKeys(keyText(), undefined);
    if (sealer.current === null) throw new Error('No key');
    const stored = sealConnectionSecret(sealer.current, connectionId, 'private_key', 'pem-text');

    // Another key (or none): only the key that sealed it opens it.
    for (const keys of [readEnvironmentKeys(keyText(), undefined), NO_ENVIRONMENT_KEYS]) {
      let other: unknown;
      try {
        openConnectionSecret(keys, connectionId, 'private_key', stored);
      } catch (error) {
        other = error;
      }
      expect(other).toBeInstanceOf(SealedValueError);
      expect((other as SealedValueError).reason).toBe('unknown_key');
      expect(unreadableSecretStatus(other as SealedValueError)).toEqual({
        reason: 'key_unavailable',
        message:
          'The stored secrets were sealed with a key this server does not have (ORCH_ENVIRONMENT_KEY)',
      });
    }

    // The right key, but the secret was moved to another name: damaged.
    let moved: unknown;
    try {
      openConnectionSecret(sealer, connectionId, 'application_secret', stored);
    } catch (error) {
      moved = error;
    }
    expect((moved as SealedValueError).reason).toBe('damaged');
    expect(unreadableSecretStatus(moved as SealedValueError)).toEqual({
      reason: 'secret_damaged',
      message: 'A stored secret is damaged or does not belong to this connection',
    });
  });
});
