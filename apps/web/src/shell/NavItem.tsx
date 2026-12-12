import { Link } from '@tanstack/react-router';
import { Icon } from '../ui/Icon';
import type { SidebarNavItem } from './extensions';

/** Classes of a sidebar navigation row (SPEC.md "Sidebar", nav item); 44px tall on phones. */
export const NAV_ITEM_CLASSES =
  'hov flex h-[34px] min-w-0 items-center gap-2.5 rounded-nav px-2.5 text-ui text-ink-2 mobile:h-11';

/** Classes added to the row of the current page. */
export const NAV_ITEM_ACTIVE_CLASSES = 'bg-selected text-ink';

/** Props of {@link NavItem}. */
export interface NavItemProps {
  /** The registered item. */
  item: SidebarNavItem;
}

/**
 * A link of the sidebar's navigation group: 16px icon and label, selected
 * fill on the current page (`aria-current="page"` from the router).
 *
 * @param props - The item.
 * @returns The link.
 */
export function NavItem({ item }: NavItemProps) {
  return (
    <Link
      {...item.link}
      className={NAV_ITEM_CLASSES}
      activeProps={{ className: NAV_ITEM_ACTIVE_CLASSES }}
    >
      <Icon name={item.icon} className="flex-none" />
      <span className="clip min-w-0 flex-1">{item.label}</span>
    </Link>
  );
}
