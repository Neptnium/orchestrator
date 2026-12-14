import {
  AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
  isAllowed,
  type Me,
  SOURCE_CONTROL_SETTINGS_PAGE_PATH,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Menu } from '../../ui/Menu';
import { cx } from '../../ui/cx';
import { ACCOUNT_SETTINGS_PATH } from '../instance-settings/paths';
import { organizationActor } from '../organizations/access';
import { SourceControlIcon } from '../source-control/SourceControlIcon';
import { useLogout } from './use-logout';
import { meQuery } from './queries';

const AVATAR_COLORS = [
  'bg-blue',
  'bg-pink',
  'bg-orange',
  'bg-green',
  'bg-red',
  'bg-violet',
] as const;

function avatarColor(email: string) {
  let hash = 0;
  const normalized = email.toLowerCase();
  for (let index = 0; index < normalized.length; index += 1) {
    hash = Math.imul(hash, 31) + normalized.charCodeAt(index);
  }
  return AVATAR_COLORS[(hash >>> 0) % AVATAR_COLORS.length];
}

/**
 * Returns the display name to show for a signed-in account.
 * @param user - Account, when available.
 * @returns Profile name or the local part of the email address.
 */
export function accountName(user: Me | undefined): string {
  return (user?.displayName ?? user?.email.split('@', 1)[0]?.trim()) || 'Account';
}

/**
 * Displays the account picture or a colored initial when the picture is unavailable.
 * @param props - Account and optional avatar size classes.
 * @returns Decorative avatar beside the account name.
 */
export function AccountAvatar({ user, className }: { user?: Me; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const url = user?.avatarUrl;
  return (
    <span
      aria-hidden="true"
      className={cx(
        'inline-flex size-7 flex-none items-center justify-center overflow-hidden rounded-full font-semibold text-ground',
        avatarColor(user?.email ?? ''),
        className,
      )}
    >
      {url !== undefined && url !== failedUrl ? (
        <img
          src={url}
          alt=""
          className="size-full object-cover"
          onError={() => {
            setFailedUrl(url);
          }}
        />
      ) : (
        Array.from(accountName(user))[0]?.toUpperCase()
      )}
    </span>
  );
}

/**
 * The sidebar's identity and account menu. Logging out clears every cached
 * query and opens the login page.
 *
 * @returns The account footer.
 */
export function AccountFooter() {
  const { data: me } = useQuery(meQuery());
  const navigate = useNavigate();
  const mutation = useLogout();
  const name = accountName(me);
  const items = [
    { value: ACCOUNT_SETTINGS_PATH, label: 'Settings', leading: <Icon name="gear" /> },
    {
      value: AGENT_ACCOUNTS_SETTINGS_PAGE_PATH,
      label: 'Agent accounts',
      leading: <Icon name="key" />,
    },
  ];
  if (isAllowed(organizationActor(me, null), 'source_control.read')) {
    items.push({
      value: SOURCE_CONTROL_SETTINGS_PAGE_PATH,
      label: 'Instance settings',
      leading: <SourceControlIcon name="sliders" />,
    });
  }
  items.push({ value: 'logout', label: 'Log out', leading: <Icon name="arrow-right" /> });

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <AccountAvatar user={me} className="text-secondary" />
      <span className="clip min-w-0 flex-1 text-ui text-ink" title={name}>
        {name}
      </span>
      <Menu
        label="Account actions"
        items={items}
        placement="top-end"
        className="min-w-[176px]"
        onSelect={(action) => {
          if (action === 'logout') mutation.mutate();
          else void navigate({ to: action });
        }}
        renderTrigger={(props) => (
          <IconButton
            {...props}
            icon="more-vertical"
            size={28}
            label={mutation.isPending ? 'Logging out…' : 'Account actions'}
            disabled={mutation.isPending}
            className="mobile:size-11!"
          />
        )}
      />
    </div>
  );
}
