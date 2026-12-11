import { type KeyObject, sign } from 'node:crypto';

/**
 * How far in the past the `iat` claim is set, in seconds.
 *
 * @remarks
 * GitHub refuses a token issued "in the future". Backdating it keeps it
 * valid when this server's clock is up to a minute ahead of GitHub's.
 */
export const APP_JWT_BACKDATE_SECONDS = 60;

/**
 * Lifetime of an App JWT after the moment it is created, in seconds.
 *
 * @remarks
 * GitHub refuses an `exp` more than 10 minutes ahead of its own clock. Nine
 * minutes leaves the same one-minute margin for a server clock that is ahead.
 * A JWT is signed for each request that needs one and never stored, so the
 * lifetime only has to cover one request.
 */
export const APP_JWT_LIFETIME_SECONDS = 540;

/** Claims of a GitHub App JWT. */
export interface AppJwtClaims {
  /** Issued at, seconds since the epoch (backdated, see {@link APP_JWT_BACKDATE_SECONDS}). */
  iat: number;
  /** Expiry, seconds since the epoch. */
  exp: number;
  /** The App id, as an integer, or the client id, as a string. */
  iss: number | string;
}

/**
 * Creates the JWT that authenticates the server as a GitHub App.
 *
 * @remarks
 * RS256 (RSASSA-PKCS1-v1_5 with SHA-256), compact serialization, built with
 * `node:crypto`. It only opens the App endpoints: finding an installation and
 * creating installation access tokens. A numeric App id is written as a JSON
 * integer, the form every GitHub version accepts for an App id; a client id
 * stays a string.
 *
 * @param appId - App id or client id, the `iss` claim.
 * @param privateKey - The App's RSA private key.
 * @param nowMs - Current time, milliseconds since the epoch.
 * @returns The signed token. A secret for as long as it is valid.
 */
export function createAppJwt(appId: string, privateKey: KeyObject, nowMs: number): string {
  const now = Math.floor(nowMs / 1000);
  const claims: AppJwtClaims = {
    iat: now - APP_JWT_BACKDATE_SECONDS,
    exp: now + APP_JWT_LIFETIME_SECONDS,
    iss: /^[1-9]\d{0,14}$/.test(appId) ? Number(appId) : appId,
  };
  const header = encodeSegment({ alg: 'RS256', typ: 'JWT' });
  const payload = encodeSegment(claims);
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), privateKey);
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

function encodeSegment(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}
