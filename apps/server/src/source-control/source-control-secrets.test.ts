import { randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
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
