import { useId, type ReactNode } from 'react';
import { Icon } from '../ui/Icon';
import { isBoolean, usePersistentState } from './use-persistent-state';

/** Props of {@link SidebarGroup}. */
export interface SidebarGroupProps {
  /** Stable key, used to remember whether the group is collapsed. */
  id: string;
  /** Group name ("Sessions"), a level-2 heading. */
  title: string;
  /** Control at the right of the header (usually a 28px `+` icon button). */
  action?: ReactNode;
  /** Control to its left, revealed on section hover or focus and on touch. */
  hoverAction?: ReactNode;
  /** The rows. */
  children: ReactNode;
}

/**
 * A collapsible group of the sidebar (SPEC.md "Sidebar", group header): the
 * 13px ink-3 name with a chevron is a disclosure button, the optional action
 * sits on the right. The collapsed state is kept across reloads.
 *
 * @param props - Key, title, action and rows.
 * @returns The group.
 */
export function SidebarGroup({ id, title, action, hoverAction, children }: SidebarGroupProps) {
  const [open, setOpen] = usePersistentState(`group.${id}.open`, true, isBoolean);
  const bodyId = useId();
  return (
    <section className="group/sidebar-section flex w-full flex-col gap-0.5">
      <div className="flex h-7 w-full items-center gap-0.5 mobile:h-11">
        <h2 className="m-0 min-w-0 flex-1 text-secondary font-medium">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => {
              setOpen(!open);
            }}
            className="hov flex h-7 w-full items-center gap-1 rounded-nav border-0 bg-transparent px-2.5 text-left text-ink-3 mobile:h-10"
          >
            <span className="clip">{title}</span>
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} className="flex-none" />
          </button>
        </h2>
        {hoverAction !== undefined && (
          <div className="flex flex-none items-center [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:opacity-0 group-hover/sidebar-section:pointer-events-auto group-hover/sidebar-section:opacity-100 group-focus-within/sidebar-section:pointer-events-auto group-focus-within/sidebar-section:opacity-100">
            {hoverAction}
          </div>
        )}
        {action !== undefined && <div className="flex flex-none items-center">{action}</div>}
      </div>
      <div id={bodyId} hidden={!open} className="flex flex-col gap-0.5 empty:hidden">
        {children}
      </div>
    </section>
  );
}
