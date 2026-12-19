import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { NAV_ITEM_ACTIVE_CLASSES, NAV_ITEM_CLASSES, RAIL_ITEM_CLASSES } from '../../shell/NavItem';
import { SidebarGroup } from '../../shell/SidebarGroup';
import { Icon } from '../../ui/Icon';
import { Tooltip } from '../../ui/Tooltip';
import { TaskSyncNavItem, TaskSyncRailItem } from '../task-sync/TaskSyncNav';
import { jobsSummaryQuery, useJobsOrganization } from './api';

/**
 * Running and waiting jobs of the caller's organization, refreshed every 5 s
 * while the tab is visible.
 * @returns The count, or null while unknown or without an organization.
 */
function useJobsCount(): number | null {
  const organizationId = useJobsOrganization();
  const { data } = useQuery({
    ...jobsSummaryQuery(organizationId ?? ''),
    enabled: typeof organizationId === 'string',
  });
  return data === undefined ? null : data.running + data.waiting;
}

function accessibleName(count: number | null): string {
  return count === null ? 'Jobs' : `Jobs, ${String(count)} running or waiting`;
}

/**
 * The sidebar's "Factory" group: the Jobs row with the live count of running
 * and waiting jobs on its right, then Task Sync, as in the reference design.
 * @returns The group, or nothing for an account without an organization.
 */
export function FactorySection() {
  const organizationId = useJobsOrganization();
  const count = useJobsCount();
  if (organizationId === null) return null;
  return (
    <SidebarGroup id="factory" title="Factory">
      <Link
        to="/jobs"
        aria-label={accessibleName(count)}
        className={NAV_ITEM_CLASSES}
        activeProps={{ className: NAV_ITEM_ACTIVE_CLASSES }}
      >
        <Icon name="list" className="flex-none" />
        <span className="clip min-w-0 flex-1">Jobs</span>
        {count !== null && count > 0 && (
          <span aria-hidden className="num flex-none text-secondary text-ink-3">
            {count}
          </span>
        )}
      </Link>
      <TaskSyncNavItem />
    </SidebarGroup>
  );
}

/**
 * The collapsed desktop rail entry of {@link FactorySection}.
 * @returns The icon link, with the count in its tooltip and name.
 */
export function FactoryRail() {
  const organizationId = useJobsOrganization();
  const count = useJobsCount();
  if (organizationId === null) return null;
  const name = accessibleName(count);
  return (
    <>
      <Tooltip content={name} placement="right-start">
        {(tooltip) => (
          <Link
            to="/jobs"
            {...tooltip}
            aria-label={name}
            className={RAIL_ITEM_CLASSES}
            activeProps={{ className: NAV_ITEM_ACTIVE_CLASSES }}
          >
            <Icon name="list" />
          </Link>
        )}
      </Tooltip>
      <TaskSyncRailItem />
    </>
  );
}
