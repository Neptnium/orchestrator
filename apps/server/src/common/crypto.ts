import { createHash, randomBytes } from 'node:crypto';

/** Prefix of newly issued runner tokens, used by server-side redaction. */
export const RUNNER_TOKEN_PREFIX = 'runner_';

/** Prefix of organization provisioning bearer credentials. */
export const SCIM_TOKEN_PREFIX = 'scim_';

/**
 * Generates an opaque random token (256 bits, base64url).
 *
 * @returns A new token, suitable for cookies and runner credentials.
 */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Hashes a token for storage.
 *
 * @remarks
 * Tokens are high-entropy random values, so a fast unsalted hash is enough and
 * allows lookup by hash. Only hashes are stored: a database leak does not leak
 * usable cookies or runner credentials.
 *
 * @param token - Token to hash.
 * @returns Hex SHA-256 of the token.
 */
export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}
