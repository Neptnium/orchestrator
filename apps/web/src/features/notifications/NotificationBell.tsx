import { useLocation, useRouter } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { Sheet } from '../../shell/Sheet';
import type { TopBarActionProps } from '../../shell/extensions';
import { cx } from '../../ui/cx';
import { IconButton } from '../../ui/IconButton';
import { Popover } from '../../ui/Popover';
import { NotificationListView } from './NotificationListView';
import { NOTIFICATIONS_HASH } from './push-delivery';
import { useNotifications } from './store';

/**
 * Bell with an unread indicator and the page-appropriate notification overlay.
 *
 * @param props - Shell page and viewport.
 * @returns The bell, except on the phone session header which only shows the panel action.
 */
export function NotificationBell({ page, compact }: TopBarActionProps) {
  if (compact && page.kind === 'session') return null;
  return <Bell compact={compact} />;
}

/**
 * Render one bell, preserving the centre's state when the top bar remounts.
 *
 * @param props - Whether the bell is in the phone layout.
 * @returns The bell and its overlay.
 */
function Bell({ compact }: { compact: boolean }) {
  const { state } = useNotifications();
  const router = useRouter();
  const location = useLocation();
  const requested = location.pathname === '/' && location.hash === NOTIFICATIONS_HASH;
  const [toggle, setToggle] = useState<{ href: string; open: boolean } | null>(null);
  const open = toggle?.href === location.href ? toggle.open : requested;
  const bell = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const unread = state.list?.unreadCount ?? 0;
  const close = (): void => {
    setToggle({ href: location.href, open: false });
    if (requested) void router.navigate({ to: '/', replace: true });
  };
  const overlay = <NotificationListView listRef={list} close={close} />;
  return (
    <>
      <IconButton
        ref={bell}
        icon="bell"
        label={unread === 0 ? 'Notifications' : `Notifications, ${unread} unread`}
        iconSize={compact ? 18 : 16}
        aria-haspopup="dialog"
        aria-expanded={open}
        className={cx(
          compact && 'size-11! rounded-[10px]',
          open && 'bg-surface-2! text-ink!',
          !open &&
            unread > 0 &&
            'after:pointer-events-none after:absolute after:top-[7px] after:right-[7px] after:size-2 after:rounded-pill after:bg-orange after:ring-2 after:ring-ground mobile:after:top-2.5 mobile:after:right-[11px]',
        )}
        onClick={() => {
          if (open) close();
          else setToggle({ href: location.href, open: true });
        }}
      />
      {compact ? (
        <Sheet open={open} onClose={close} label="Notifications" returnFocusRef={bell}>
          {overlay}
        </Sheet>
      ) : (
        <Popover
          open={open}
          onClose={close}
          anchorRef={bell}
          initialFocusRef={list}
          label="Notifications"
          placement="bottom-end"
          offset={7}
          className="w-[440px]"
        >
          {overlay}
        </Popover>
      )}
    </>
  );
}
