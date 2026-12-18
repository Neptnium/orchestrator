import type { Me } from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useCallback, useRef, useState } from 'react';
import { useShellLayout } from '../../shell/layout';
import { Icon } from '../../ui/Icon';
import { IconButton } from '../../ui/IconButton';
import { Popover } from '../../ui/Popover';
import { Tooltip, type TooltipTriggerProps } from '../../ui/Tooltip';
import { cx } from '../../ui/cx';
import { ACCOUNT_SETTINGS_PATH } from '../instance-settings/paths';
import { roleLabels } from '../organizations/access';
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
  const { isMobile, sidebarOpen } = useShellLayout();
  const collapsed = !isMobile && !sidebarOpen;
  const settings = (tooltip?: TooltipTriggerProps) => (
    <IconButton
      {...tooltip}
      icon="gear"
      label="Settings"
      className="mobile:size-11!"
      onClick={() => {
        void navigate({ to: ACCOUNT_SETTINGS_PATH });
      }}
    />
  );
  return (
    <div className={cx('flex min-w-0 flex-1 items-center gap-1', collapsed && 'flex-col')}>
      {collapsed ? (
        <Tooltip content={accountName(me)} placement="right-start">
          {(tooltip) => <AccountMenu user={me} tooltip={tooltip} />}
        </Tooltip>
      ) : (
        <AccountMenu user={me} />
      )}
      {isMobile ? (
        settings()
      ) : (
        <Tooltip content="Settings" placement={collapsed ? 'right-start' : 'top'}>
          {settings}
        </Tooltip>
      )}
    </div>
  );
}

function AccountMenu({ user, tooltip }: { user?: Me; tooltip?: TooltipTriggerProps }) {
  const collapsed = tooltip !== undefined;
  const mutation = useLogout();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const { ref: tooltipRef, ...triggerProps } = tooltip ?? {};
  const registerAnchor = useCallback(
    (node: HTMLButtonElement | null) => {
      anchor.current = node;
      tooltipRef?.(node);
    },
    [tooltipRef],
  );
  const name = accountName(user);
  const organization = user?.currentOrganization;
  const close = () => {
    setOpen(false);
  };
  return (
    <>
      <button
        {...triggerProps}
        ref={registerAnchor}
        type="button"
        aria-label={`Account: ${name}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => {
          setOpen(!open);
        }}
        className={cx(
          'hov flex h-[34px] items-center gap-2 rounded-nav text-left text-ui text-ink aria-expanded:bg-selected',
          collapsed ? 'w-[34px] justify-center' : 'min-w-0 flex-1 px-1.5 mobile:h-11',
        )}
      >
        <AccountAvatar user={user} className="size-6! text-secondary" />
        {!collapsed && (
          <span className="clip min-w-0" title={name}>
            {name}
          </span>
        )}
      </button>
      <Popover
        open={open}
        onClose={close}
        anchorRef={anchor}
        label="Account"
        placement={collapsed ? 'right-start' : 'top-start'}
        className="w-60 p-1"
      >
        <div className="space-y-0.5 px-2 py-1.5 [overflow-wrap:anywhere]">
          <div className="text-ui font-medium text-ink">{name}</div>
          {user !== undefined && <div className="text-secondary text-ink-2">{user.email}</div>}
          {organization != null ? (
            <div className="text-secondary text-ink-3">
              {organization.name} · {roleLabels[organization.role]}
            </div>
          ) : (
            user?.admin === true && <div className="text-secondary text-ink-3">Instance admin</div>
          )}
        </div>
        <hr className="my-1 border-0 border-t border-line" />
        <button
          type="button"
          disabled={mutation.isPending}
          onClick={() => {
            close();
            mutation.mutate();
          }}
          className="hov flex min-h-8 items-center gap-2 rounded-control px-2 text-left text-ui text-red mobile:min-h-11"
        >
          <Icon name="arrow-right" size={14} />
          Log out
        </button>
      </Popover>
    </>
  );
}
