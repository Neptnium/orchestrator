import { AUDIT_LOG_SETTINGS_PAGE_PATH } from '@app/protocol';
import { createRoute, useNavigate } from '@tanstack/react-router';
import { shellRoute } from '../../app/shell-route';
import { AuditLogPage } from './AuditLogPage';
import { validateAuditLogSearch } from './search';

/**
 * The page bound to the route's search params: each filter change replaces
 * the URL (no history entry per change).
 *
 * @returns The page.
 */
function AuditLogRoutePage() {
  const search = auditLogRoute.useSearch();
  const navigate = useNavigate();
  return (
    <AuditLogPage
      search={search}
      onSearch={(update) => {
        void navigate({
          to: AUDIT_LOG_SETTINGS_PAGE_PATH,
          // Read from the latest location, so a change made before the
          // previous one landed keeps it.
          search: (previous) => update(validateAuditLogSearch(previous as Record<string, unknown>)),
          replace: true,
        });
      }}
    />
  );
}

/**
 * `/settings/audit-log` (`AUDIT_LOG_SETTINGS_PAGE_PATH`): the audit log of
 * the server, for admins, in the instance settings.
 */
export const auditLogRoute = createRoute({
  getParentRoute: () => shellRoute,
  path: AUDIT_LOG_SETTINGS_PAGE_PATH,
  validateSearch: validateAuditLogSearch,
  component: AuditLogRoutePage,
});
