import {
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  SourceControlRedirectQuerySchema,
  type SourceControlRedirectQuery,
} from '@app/protocol';
import { createRoute, useNavigate } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { SourceControlPage } from './SourceControlPage';

/**
 * Reads the query a provider's callback leaves (`connection`, `outcome`,
 * `error`), leniently: a value this client does not know reads as absent.
 *
 * @remarks
 * Every key is returned, `undefined` when unknown: the router lays a route's
 * validated search over its parents' raw search, so a key left out would
 * come back with the raw value (`?error=bogus`).
 *
 * @param search - Raw search params.
 * @returns The known values.
 */
export function validateSourceControlSearch(
  search: Record<string, unknown>,
): SourceControlRedirectQuery {
  const { connection, outcome, error } = SourceControlRedirectQuerySchema.parse({
    connection: search.connection,
    outcome: search.outcome,
    error: search.error,
  });
  return { connection, outcome, error };
}

/**
 * The page bound to the route's search params.
 *
 * @returns The page.
 */
function SourceControlRoutePage() {
  const query = sourceControlRoute.useSearch();
  const navigate = useNavigate();
  return (
    <SourceControlPage
      query={query}
      onDismissQuery={() => {
        void navigate({ to: SOURCE_CONTROL_SETTINGS_PAGE_PATH, search: {}, replace: true });
      }}
    />
  );
}

/**
 * `/settings/source-control` (`SOURCE_CONTROL_SETTINGS_PAGE_PATH`): the
 * instance's source control connections, for admins. Every browser callback
 * of a connection flow ends here.
 */
export const sourceControlRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
  validateSearch: validateSourceControlSearch,
  component: SourceControlRoutePage,
});
