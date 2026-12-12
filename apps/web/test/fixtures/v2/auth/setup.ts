import type { MockResponse } from '../contracts.ts';
import { error, fields, json } from '../responses.ts';
import { account } from './account.ts';

/** The one-time setup token `POST /api/setup` accepts. */
export const FIXTURE_SETUP_TOKEN = 'fixture-setup-token-0123456789';

/**
 * What `POST /api/setup` answers, like the server: 409 once an account
 * exists, 403 for another token than {@link FIXTURE_SETUP_TOKEN}, else the
 * new admin (the sample account).
 *
 * @param body - Request body (`token`, `email`, `password`).
 * @param setupNeeded - Whether setup is still needed.
 * @returns The response.
 */
export function setupAnswer(body: unknown, setupNeeded: boolean): MockResponse {
  if (!setupNeeded) {
    return error(
      409,
      'Conflict',
      'Setup is not available: an account already exists. Log in instead.',
    );
  }
  if (fields(body).token !== FIXTURE_SETUP_TOKEN) {
    return error(
      403,
      'Forbidden',
      'Invalid setup token. Copy it from the latest FIRST-RUN SETUP line of the server logs.',
    );
  }
  return json(200, account);
}
