import { isAllowed } from '@app/protocol';
import { organizationActor } from '../organizations/access';
import { useQuery } from '@tanstack/react-query';
import { Link, useMatchRoute } from '@tanstack/react-router';
import { Tooltip } from '../../ui/Tooltip';
import { meQuery } from '../auth/queries';
import { SourceControlIcon } from './SourceControlIcon';

/**
 * Sidebar footer entry of the instance settings (SPEC.md "Sidebar", footer:
 * the settings button), for admins only: `Me.admin` says who may manage
 * source control, and a server from before it (no `admin`) shows nothing.
 * A link, since it opens a page; selected on that page.
 *
 * @returns The link, or nothing.
 */
export function InstanceSettingsLink() {
  const matchRoute = useMatchRoute();
  const selected = matchRoute({ to: '/settings/model-routing' }) !== false;
  const { data: me } = useQuery(meQuery());
  if (!isAllowed(organizationActor(me, null), 'source_control.read')) return null;
  return (
    <Tooltip content="Instance settings">
      {(tooltip) => (
        <Link
          {...tooltip}
          to="/settings/source-control"
          aria-label="Instance settings"
          className={`hov inline-flex size-7 flex-none items-center justify-center rounded-control text-ink-3 no-underline mobile:size-10 ${selected ? 'bg-surface-2 text-ink!' : ''}`}
          activeProps={{ className: 'bg-surface-2 text-ink!' }}
        >
          <SourceControlIcon name="sliders" />
        </Link>
      )}
    </Tooltip>
  );
}
