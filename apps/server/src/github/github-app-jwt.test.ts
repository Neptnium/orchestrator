import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  APP_JWT_BACKDATE_SECONDS,
  APP_JWT_LIFETIME_SECONDS,
  createAppJwt,
} from './github-app-jwt.js';
import {
  normalizePrivateKeyPem,
  parseAppPrivateKey,
  privateKeySecretParts,
} from './github-app-key.js';

// Generated for this run: no key is ever committed, not even a test one.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const pkcs8 = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function decode(segment: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>;
}

describe('GitHub App JWT', () => {
  const now = Date.UTC(2026, 11, 11, 22, 0, 0) + 123;
  const jwt = createAppJwt('424242', privateKey, now);
  const [header = '', payload = '', signature = ''] = jwt.split('.');

  it('is a compact JWS with three base64url segments and an RS256 header', () => {
    expect(jwt.split('.')).toHaveLength(3);
    expect(jwt).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(decode(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
  });

  it('carries only the issuer, a backdated issue time and a short expiry', () => {
    const seconds = Math.floor(now / 1000);
    expect(decode(payload)).toEqual({
      iss: 424242,
      iat: seconds - APP_JWT_BACKDATE_SECONDS,
      exp: seconds + APP_JWT_LIFETIME_SECONDS,
    });
  });

  it('writes a numeric App id as an integer and a client id as a string', () => {
    const issuer = (appId: string): unknown =>
      decode(createAppJwt(appId, privateKey, now).split('.')[1] ?? '').iss;
    expect(issuer('424242')).toBe(424242);
    expect(issuer('7')).toBe(7);
    expect(issuer('Iv23liSYNTHETICid')).toBe('Iv23liSYNTHETICid');
    expect(issuer('0x10')).toBe('0x10');
    // Not a number GitHub would have assigned: left as it is.
    expect(issuer('007')).toBe('007');
  });

  it('stays inside the 10 minutes GitHub accepts, with a minute of margin on both sides', () => {
    const claims = decode(payload) as { iat: number; exp: number };
    const seconds = Math.floor(now / 1000);
    expect(seconds - claims.iat).toBeGreaterThanOrEqual(60);
    expect(claims.exp - seconds).toBeLessThanOrEqual(600 - 60);
    expect(claims.exp - seconds).toBeGreaterThan(60);
  });

  it('is signed with RSASSA-PKCS1-v1_5 SHA-256 over header.payload', () => {
    const signed = Buffer.from(`${header}.${payload}`);
    expect(verify('RSA-SHA256', signed, publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    const tampered = Buffer.from(`${header}.${payload}x`);
    expect(verify('RSA-SHA256', tampered, publicKey, Buffer.from(signature, 'base64url'))).toBe(
      false,
    );
  });

  it('does not verify with another key', () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey;
    const signed = Buffer.from(`${header}.${payload}`);
    expect(verify('RSA-SHA256', signed, other, Buffer.from(signature, 'base64url'))).toBe(false);
  });
});

describe('GitHub App private key', () => {
  it('parses the PKCS#1 PEM GitHub generates and PKCS#8', () => {
    for (const pem of [pkcs1, pkcs8]) {
      const key = parseAppPrivateKey(pem);
      expect(key.asymmetricKeyType).toBe('rsa');
      expect(createPublicKey(key).export({ type: 'spki', format: 'pem' })).toBe(
        publicKey.export({ type: 'spki', format: 'pem' }),
      );
    }
  });

  it('accepts a key written on one line with literal \\n, and CRLF line endings', () => {
    const oneLine = pkcs1.trim().replaceAll('\n', '\\n');
    expect(oneLine).not.toContain('\n');
    expect(normalizePrivateKeyPem(oneLine)).toBe(pkcs1);
    expect(normalizePrivateKeyPem(pkcs1.replaceAll('\n', '\r\n'))).toBe(pkcs1);
    expect(normalizePrivateKeyPem(`  ${pkcs1}\n\n`)).toBe(pkcs1);
    expect(() => parseAppPrivateKey(normalizePrivateKeyPem(oneLine))).not.toThrow();
  });

  it('refuses text that is not a private key, without quoting it', () => {
    const body = pkcs1.split('\n')[1] ?? '';
    const broken = pkcs1.replace(body, 'AAAA');
    for (const bad of [
      '',
      'not a key',
      broken,
      publicKey.export({ type: 'spki', format: 'pem' }),
    ]) {
      let message = '';
      try {
        parseAppPrivateKey(String(bad));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('not an unencrypted PEM private key');
    }
  });

  it('refuses an encrypted key and a key that is not RSA', () => {
    const encrypted = privateKey
      .export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'synthetic' })
      .toString();
    expect(() => parseAppPrivateKey(encrypted)).toThrow('not an unencrypted PEM private key');
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' })
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    expect(() => parseAppPrivateKey(ec)).toThrow(/not an RSA key/);
  });

  it('lists the whole PEM and each body line as values to redact', () => {
    const parts = privateKeySecretParts(pkcs1);
    const lines = pkcs1.split('\n').filter((line) => line !== '' && !line.startsWith('-----'));
    expect(lines.length).toBeGreaterThan(10);
    expect(parts).toContain(pkcs1);
    for (const line of lines) expect(parts).toContain(line);
    expect(parts.some((part) => part.startsWith('-----') && !part.includes('\n'))).toBe(false);
    // Sanity: the parts are the key, not something else.
    expect(createPrivateKey(parts[0] ?? '').asymmetricKeyType).toBe('rsa');
  });
});
