import {
  ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  type Me,
  type RepositoryGrant,
} from '@app/protocol';
import type { ApiClient } from './harness.js';

/**
 * Grants a test repository pattern to the authenticated instance admin's current organization.
 *
 * @param api - Authenticated instance admin client.
 * @param connectionId - Connection to grant.
 * @param pattern - Repository pattern for the fixture.
 * @returns The grant added by the API.
 */
export async function grantTestRepository(
  api: ApiClient,
  connectionId = ENVIRONMENT_SOURCE_CONTROL_CONNECTION_ID,
  pattern = '*',
): Promise<RepositoryGrant> {
  const account = await api.json<Me>('GET', '/api/auth/me');
  return api.json<RepositoryGrant>('POST', '/api/instance/repository-grants', {
    organizationId: account.currentOrganization?.id,
    connectionId,
    pattern,
  });
}
