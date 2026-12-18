import { Link } from '@tanstack/react-router';
import { BrandGlyph } from '../ui/BrandGlyph';
import { cx } from '../ui/cx';
import { IconButton } from '../ui/IconButton';
import { Tooltip } from '../ui/Tooltip';
import { Wordmark } from '../ui/Wordmark';
import { useShellExtensions } from './extensions';
import { SIDEBAR_HIDE_BUTTON_ID } from './focus-targets';
import { NavItem, RAIL_ITEM_CLASSES } from './NavItem';

/** Props of {@link Sidebar}. */
export interface SidebarProps {
  /** Desktop column, compact desktop rail, or phone drawer. */
  variant: 'desktop' | 'rail' | 'drawer';
  /** Associates the desktop navigation with its resize separator. */
  id?: string;
  /** Called by the header's sidebar button (hide the rail, close the drawer). */
  onToggle: () => void;
}

/**
 * The sidebar of SPEC.md: header (sidebar button, glyph and name), then the
 * registered navigation items, sections and footer entries. It renders no
 * entry of its own, so nothing in it is a dead link.
 *
 * @param props - Variant and toggle handler.
 * @returns The `nav` landmark.
 */
export function Sidebar({ variant, id, onToggle }: SidebarProps) {
  const { navItems, sidebarSections, sidebarFooter } = useShellExtensions();
  const collapsed = variant === 'rail';
  const toggleLabel = variant === 'drawer' ? 'Close navigation' : 'Hide sidebar';
  return (
    <nav
      id={id}
      aria-label="Main"
      className={cx(
        'flex h-full min-h-0 w-full flex-col py-2.5',
        collapsed ? 'items-center gap-2' : 'gap-[18px] px-3',
      )}
    >
      {collapsed ? (
        <Tooltip content="Home" placement="right-start">
          {(tooltip) => (
            <Link {...tooltip} to="/" aria-label="Home" className={RAIL_ITEM_CLASSES}>
              <BrandGlyph size={18} />
            </Link>
          )}
        </Tooltip>
      ) : (
        <div className="flex h-8 flex-none items-center gap-2 mobile:h-11">
          {variant === 'desktop' ? (
            <Tooltip content={toggleLabel} placement="bottom-start">
              {(tooltip) => (
                <IconButton
                  {...tooltip}
                  id={SIDEBAR_HIDE_BUTTON_ID}
                  icon="sidebar"
                  label={toggleLabel}
                  onClick={onToggle}
                  className="size-8!"
                />
              )}
            </Tooltip>
          ) : (
            // No tooltip in the drawer: it opens with focus on this button, on touch screens.
            <IconButton
              icon="sidebar"
              label={toggleLabel}
              iconSize={18}
              onClick={onToggle}
              className="size-11! rounded-[10px]"
            />
          )}
          <Link
            to="/"
            className={cx(
              'rounded-control text-ink',
              variant === 'drawer' && 'inline-flex h-full items-center',
            )}
          >
            <Wordmark />
          </Link>
        </div>
      )}
      {navItems.length > 0 && (
        <div className="flex flex-none flex-col gap-0.5">
          {navItems.map((item) => (
            <NavItem key={item.id} item={item} collapsed={collapsed} />
          ))}
        </div>
      )}
      <div
        className={cx(
          'flex min-h-0 flex-1 flex-col overflow-y-auto',
          collapsed ? 'w-full items-center gap-1' : '-mx-3 gap-[18px] px-3',
        )}
      >
        {sidebarSections.map(({ id, Component, RailComponent }) => {
          const Section = collapsed ? RailComponent : Component;
          return Section && <Section key={id} />;
        })}
      </div>
      {sidebarFooter.length > 0 && (
        <div className="flex flex-none items-center gap-0.5 [&>:first-child]:min-w-0 [&>:first-child]:flex-1">
          {sidebarFooter.map(({ id, Component }) => (
            <Component key={id} />
          ))}
        </div>
      )}
    </nav>
  );
}
