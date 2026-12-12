import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';

/** VAPID identity: public P-256 point and in-memory signing key. */
export interface VapidIdentity {
  publicKey: string;
  privateKey: KeyObject;
}

const WRAPPING_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const RECORD_BYTES = 4096;
const HEADER_BYTES = 16 + 4 + 1 + 65;

/** Maximum bytes of JSON in a single 4 KiB Web Push message. */
export const MAX_PUSH_PLAINTEXT_BYTES = RECORD_BYTES - HEADER_BYTES - TAG_BYTES - 1;

/**
 * Generates a P-256 VAPID identity.
 * @returns Signing key and uncompressed, base64url-encoded public point.
 * @throws Error if the generated public point cannot be exported.
 */
export function generateVapid(): VapidIdentity {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const point = publicKey.export({ format: 'jwk' });
  if (point.x === undefined || point.y === undefined) throw new Error('Invalid VAPID public point');
  const raw = Buffer.concat([
    Buffer.of(4),
    Buffer.from(point.x, 'base64url'),
    Buffer.from(point.y, 'base64url'),
  ]);
  return { privateKey, publicKey: raw.toString('base64url') };
}

/**
 * Wraps the private PKCS#8 key with AES-256-GCM and binds it to its public point.
 * @param identity - VAPID identity.
 * @param key - Server wrapping key.
 * @returns Version, random 96-bit nonce, tag, and ciphertext.
 */
export function sealVapid(identity: VapidIdentity, key: Buffer): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce).setAAD(
    wrappingContext(identity.publicKey),
  );
  const data = Buffer.concat([
    cipher.update(identity.privateKey.export({ type: 'pkcs8', format: 'der' })),
    cipher.final(),
  ]);
  return Buffer.concat([Buffer.of(WRAPPING_VERSION), nonce, cipher.getAuthTag(), data]);
}

/**
 * Opens an authenticated VAPID key record without falling back to a new identity.
 * @param publicKey - Stored public point.
 * @param sealed - Stored versioned ciphertext.
 * @param key - Server wrapping key.
 * @returns VAPID identity.
 * @throws Error if the version, wrapping key or encrypted record is invalid.
 */
export function openVapid(publicKey: string, sealed: Buffer, key: Buffer): VapidIdentity {
  if (sealed[0] !== WRAPPING_VERSION || sealed.length <= 1 + NONCE_BYTES + TAG_BYTES) {
    throw new Error('Invalid VAPID key record');
  }
  const tagStart = 1 + NONCE_BYTES;
  const dataStart = tagStart + TAG_BYTES;
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(1, tagStart))
    .setAAD(wrappingContext(publicKey))
    .setAuthTag(sealed.subarray(tagStart, dataStart));
  const bytes = Buffer.concat([decipher.update(sealed.subarray(dataStart)), decipher.final()]);
  return { publicKey, privateKey: createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' }) };
}

function wrappingContext(publicKey: string): Buffer {
  return Buffer.from(`vapid-key-v${WRAPPING_VERSION.toString()}\0${publicKey}`, 'ascii');
}

/**
 * Builds the RFC 8292 VAPID Authorization header.
 * @param identity - VAPID signing identity.
 * @param audience - Origin of the push endpoint.
 * @param subject - Optional operator contact as a mailto or HTTPS URL.
 * @returns VAPID header value.
 */
export function vapidAuthorization(
  identity: VapidIdentity,
  audience: string,
  subject?: string,
): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + 3600,
      sub: subject,
    }),
  ).toString('base64url');
  const message = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(message), {
    key: identity.privateKey,
    dsaEncoding: 'ieee-p1363',
  }).toString('base64url');
  return `vapid t=${message}.${signature}, k=${identity.publicKey}`;
}

/**
 * Encrypts one RFC 8291 Web Push record with an ephemeral sender key and random salt.
 * @param plaintext - UTF-8 message within the 4 KiB wire limit.
 * @param receiver - Browser's uncompressed P-256 public key.
 * @param auth - Browser's 16-byte authentication secret.
 * @param sender - Ephemeral sender key (injectable for the RFC test vector).
 * @param salt - Random 16-byte content salt (injectable for the RFC test vector).
 * @returns RFC 8188 header and encrypted final record.
 * @throws RangeError when the payload exceeds the single-record limit.
 */
export function encryptPushRecord(
  plaintext: Buffer,
  receiver: Buffer,
  auth: Buffer,
  sender = ephemeralKey(),
  salt = randomBytes(16),
): Buffer {
  if (plaintext.length > MAX_PUSH_PLAINTEXT_BYTES) throw new RangeError('Push payload too large');
  const publicPoint = sender.getPublicKey();
  const ikm = Buffer.from(
    hkdfSync(
      'sha256',
      sender.computeSecret(receiver),
      auth,
      Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), receiver, publicPoint]),
      32,
    ),
  );
  const key = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: aes128gcm\0', 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, 'Content-Encoding: nonce\0', 12));
  const header = Buffer.alloc(HEADER_BYTES);
  salt.copy(header);
  header.writeUInt32BE(RECORD_BYTES, 16);
  header.writeUInt8(publicPoint.length, 20);
  publicPoint.copy(header, 21);

  const cipher = createCipheriv('aes-128-gcm', key, nonce);
  return Buffer.concat([
    header,
    cipher.update(plaintext),
    cipher.update(Buffer.of(2)), // RFC 8188 final-record delimiter
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

function ephemeralKey() {
  const sender = createECDH('prime256v1');
  sender.generateKeys();
  return sender;
}
