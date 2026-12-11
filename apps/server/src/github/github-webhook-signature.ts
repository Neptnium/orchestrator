import { createHmac, timingSafeEqual } from 'node:crypto';

/** Header carrying the HMAC SHA-256 signature of a GitHub webhook delivery. */
export const GITHUB_SIGNATURE_HEADER = 'x-hub-signature-256';

/**
 * Checks the signature of a GitHub webhook delivery.
 *
 * @remarks
 * GitHub sends `sha256=` followed by the lowercase hex HMAC SHA-256 of the
 * request body, keyed with the webhook secret. The body must be the bytes exactly as
 * received: a body that was parsed and serialised again does not verify. The
 * comparison takes the same time whatever the signature, so an attacker
 * cannot find the right one byte by byte.
 *
 * @param secret - The webhook secret configured on the GitHub App.
 * @param payload - Raw request body. A string is hashed as UTF-8.
 * @param signature - Value of the {@link GITHUB_SIGNATURE_HEADER} header.
 * @returns True when the signature is valid. False for a missing or
 *   malformed header, a wrong signature, or an empty secret.
 */
export function verifyWebhookSignature(
  secret: string,
  payload: Buffer | string,
  signature: string | null | undefined,
): boolean {
  if (secret === '' || signature === null || signature === undefined) return false;
  const match = /^sha256=([0-9a-f]{64})$/.exec(signature.trim());
  if (match?.[1] === undefined) return false;
  const expected = createHmac('sha256', secret).update(payload).digest();
  const given = Buffer.from(match[1], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
