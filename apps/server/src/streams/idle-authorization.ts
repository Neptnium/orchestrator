import { hashToken } from '../common/crypto.js';

const WINDOW_MS = 1_000;
const owners = new WeakMap<object, Map<string, Promise<boolean>>>();

/**
 * Shares one idle authorization read among streams with identical credentials and scope.
 * Delivery and access-change handlers still perform fresh authorization.
 * @param owner - This server's authorization service.
 * @param credential - Cookie secret or personal access token ID.
 * @param scope - Credential kind, route and resource being checked.
 * @param check - Fresh authorization read.
 * @returns The authorization result for this short polling window.
 */
export function idleAuthorization(
  owner: object,
  credential: string,
  scope: string,
  check: () => Promise<boolean>,
): Promise<boolean> {
  let checks = owners.get(owner);
  if (checks === undefined) {
    checks = new Map();
    owners.set(owner, checks);
  }
  const key = `${scope}:${hashToken(credential)}`;
  const previous = checks.get(key);
  if (previous !== undefined) return previous;
  const result = check();
  checks.set(key, result);
  const window = checks;
  setTimeout(() => window.delete(key), WINDOW_MS).unref();
  return result;
}
