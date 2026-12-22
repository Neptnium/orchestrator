import { createECDH, createPublicKey, randomBytes, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { NO_ENVIRONMENT_KEYS, readEnvironmentKeys } from '../environment/environment-cipher.js';
import { decodeRetiredPushKey, loadPushConfig, retiredPushKeyWarning } from './push-config.js';
import {
  encryptPushRecord,
  generateVapid,
  MAX_PUSH_PLAINTEXT_BYTES,
  openVapid,
  sealVapid,
  vapidAuthorization,
} from './push-crypto.js';
import { publicPushAddress, PushEndpointRejected } from './push-transport.js';

describe('Web Push cryptography', () => {
  it('encrypts the RFC 8291 section 5 public test vector byte for byte', () => {
    const sender = createECDH('prime256v1');
    sender.setPrivateKey(Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'));
    const receiver = Buffer.from(
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
      'base64url',
    );
    const wired = encryptPushRecord(
      Buffer.from('When I grow up, I want to be a watermelon'),
      receiver,
      Buffer.from('BTBZMqHH6r4Tts7J_aSIgg', 'base64url'),
      sender,
      Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
    );
    expect(wired.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
        'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
        'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('fits a maximum-sized single record and rejects larger payloads', () => {
    const receiver = createECDH('prime256v1').generateKeys();
    const auth = randomBytes(16);
    expect(encryptPushRecord(Buffer.alloc(MAX_PUSH_PLAINTEXT_BYTES), receiver, auth)).toHaveLength(
      4096,
    );
    expect(() =>
      encryptPushRecord(Buffer.alloc(MAX_PUSH_PLAINTEXT_BYTES + 1), receiver, auth),
    ).toThrow(RangeError);
  });

  it('wraps and authenticates a key, then signs an audience-bound ES256 token', () => {
    const identity = generateVapid();
    const wrappingKey = randomBytes(32);
    const sealed = sealVapid(identity, wrappingKey);
    expect(sealVapid(identity, wrappingKey)).not.toEqual(sealed);
    expect(() => openVapid(identity.publicKey, sealed, randomBytes(32))).toThrow();
    expect(() => openVapid(generateVapid().publicKey, sealed, wrappingKey)).toThrow();
    const opened = openVapid(identity.publicKey, sealed, wrappingKey);
    const audience = 'https://push.example.com';
    const subject = 'mailto:admin@example.com';
    const [jwt, advertised] = vapidAuthorization(opened, audience, subject).split(', k=');
    expect(advertised).toBe(identity.publicKey);
    const [header = '', claims = '', signature = ''] = (jwt ?? '')
      .slice('vapid t='.length)
      .split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    });
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      aud: audience,
      sub: subject,
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        {
          key: createPublicKey(identity.privateKey),
          dsaEncoding: 'ieee-p1363',
        },
        Buffer.from(signature, 'base64url'),
      ),
    ).toBe(true);
  });

  it('allows a VAPID token without contact details on installations using first-run setup', () => {
    const audience = 'https://push.example.com';
    const [, claims = ''] = vapidAuthorization(generateVapid(), audience).split('.', 2);
    const decoded: unknown = JSON.parse(Buffer.from(claims, 'base64url').toString());
    expect(decoded).toMatchObject({ aud: audience });
    expect(decoded).not.toHaveProperty('sub');
  });

  it('derives the sealing key from ORCH_ENVIRONMENT_KEY and keeps former keys for a rotation', () => {
    expect(loadPushConfig(NO_ENVIRONMENT_KEYS, undefined)).toEqual({
      sealingKey: null,
      formerKeys: [],
      retiredKey: null,
    });
    const current = randomBytes(32).toString('base64');
    const former = randomBytes(32).toString('base64');
    const config = loadPushConfig(readEnvironmentKeys(current, former), undefined);
    const again = loadPushConfig(readEnvironmentKeys(current, undefined), undefined);
    expect(config.sealingKey).toHaveLength(32);
    expect(config.sealingKey).toEqual(again.sealingKey);
    expect(config.formerKeys).toEqual([
      loadPushConfig(readEnvironmentKeys(former, undefined), undefined).sealingKey,
    ]);
    // A labelled derivation: never the configured key, nor the key of another purpose.
    const keys = readEnvironmentKeys(current, undefined).current;
    expect(config.sealingKey).not.toEqual(Buffer.from(current, 'base64'));
    expect(config.sealingKey).not.toEqual(keys?.chatNotificationsKey);
    expect(config.sealingKey).not.toEqual(keys?.aesKey);
  });

  it('keeps the retired variable only to reseal, with one warning and no validation', () => {
    const retired = randomBytes(32).toString('base64url');
    const keys = readEnvironmentKeys(randomBytes(32).toString('base64'), undefined);
    const config = loadPushConfig(keys, ` ${retired} `);
    expect(config.retiredKey).toBe(retired);
    expect(decodeRetiredPushKey(config.retiredKey)).toEqual(Buffer.from(retired, 'base64url'));
    expect(decodeRetiredPushKey('short')).toBeNull();
    expect(decodeRetiredPushKey(null)).toBeNull();
    expect(loadPushConfig(keys, '').retiredKey).toBeNull();
    // Only once nothing is sealed with it any more may it go.
    const done = retiredPushKeyWarning(config, true);
    expect(done).toContain('ORCH_PUSH_ENCRYPTION_KEY is no longer used');
    expect(done).toContain('Remove the variable');
    expect(done).not.toContain(retired);
    const pending = retiredPushKeyWarning(loadPushConfig(NO_ENVIRONMENT_KEYS, retired), false);
    expect(pending).toContain('keep it for now');
    expect(pending).not.toContain('Remove the variable');
    expect(pending).not.toContain(retired);
    expect(retiredPushKeyWarning(loadPushConfig(keys, undefined), true)).toBeNull();
    expect(retiredPushKeyWarning(loadPushConfig(keys, undefined), false)).toBeNull();
  });
});

describe('push endpoint DNS filtering', () => {
  it.each([
    ['127.2.0.1', 4],
    ['10.0.0.2', 4],
    ['169.254.169.254', 4],
    ['100.64.0.1', 4],
    ['::1', 6],
    ['::ffff:127.0.0.1', 6],
    ['fe80::1', 6],
    ['fc00::1', 6],
    ['2002:7f00:1::1', 6],
    ['64:ff9b::a00:1', 6],
    ['2001:db8::1', 6],
  ])('refuses %s even alongside a public address', (address, family) => {
    expect(() =>
      publicPushAddress([
        { address: '8.8.8.8', family: 4 },
        { address, family },
      ]),
    ).toThrow(PushEndpointRejected);
  });

  it('accepts a public address and rejects missing DNS answers', () => {
    const address = { address: '2606:4700::1111', family: 6 };
    expect(publicPushAddress([address])).toBe(address);
    expect(() => publicPushAddress([])).toThrow(PushEndpointRejected);
  });
});
