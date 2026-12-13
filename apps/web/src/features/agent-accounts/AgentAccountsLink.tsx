import { AGENT_ACCOUNTS_SETTINGS_PAGE_PATH } from '@app/protocol';
import { Link } from '@tanstack/react-router';
import { Icon } from '../../ui/Icon';
import { Tooltip } from '../../ui/Tooltip';

/**
 * Sidebar footer entry of the user's agent accounts (SPEC.md "Sidebar",
 * footer), for every account: each person adds their own keys and sign-ins.
 * A link, since it opens a page; selected on that page.
 *
 * @returns The link.
 */
export function AgentAccountsLink() {
  return (
    <Tooltip content="Agent accounts">
      {(tooltip) => (
        <Link
          {...tooltip}
          to={AGENT_ACCOUNTS_SETTINGS_PAGE_PATH}
          aria-label="Agent accounts"
          className="hov inline-flex size-7 flex-none items-center justify-center rounded-control text-ink-3 no-underline mobile:size-10"
          activeProps={{ className: 'bg-surface-2 text-ink!' }}
        >
          <Icon name="key" />
        </Link>
      )}
    </Tooltip>
  );
}
