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
export function SidebarGroup({ id, title, action, children }: SidebarGroupProps) {
  const [open, setOpen] = usePersistentState(`group.${id}.open`, true, isBoolean);
  const bodyId = useId();
  return (
    <section className="flex flex-col gap-0.5">
      <div className="flex h-7 items-center pl-1.5 mobile:h-11">
        <h2 className="m-0 text-secondary font-medium">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => {
              setOpen(!open);
            }}
            className="hov inline-flex h-6 items-center gap-1 rounded-chip border-0 bg-transparent px-1 text-ink-3 mobile:h-10"
          >
            {title}
            <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
          </button>
        </h2>
        {action !== undefined && <div className="ml-auto flex items-center">{action}</div>}
      </div>
      <div id={bodyId} hidden={!open} className="flex flex-col gap-0.5">
        {children}
      </div>
    </section>
  );
}
