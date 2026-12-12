import type { AgentEffort } from '@app/protocol';
import { useEffect, useRef, type KeyboardEvent, type RefObject } from 'react';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { PopoverSurface } from '../../../ui/PopoverSurface';
import { Portal } from '../../../ui/Portal';
import { useDismiss } from '../../../ui/use-dismiss';
import { useFocusReturn } from '../../../ui/use-focus-return';
import { useBesidePosition } from './beside-position';
import { effortLabel } from './catalog';

/** Props of {@link EffortMenu}. */
export interface EffortMenuProps {
  /** Whether it is shown. */
  open: boolean;
  /** Closes it; focus goes back to the effort row. */
  onClose: () => void;
  /** The effort row that opens it, inside the model picker. */
  rowRef: RefObject<HTMLButtonElement | null>;
  /** Selector of the picker's surface, an ancestor of the row. */
  panelSelector: string;
  /** Levels the model accepts ("Default" is always offered first). */
  efforts: readonly AgentEffort[];
  /** Current effort; null: default. */
  value: AgentEffort | null;
  /** Called with the chosen effort. */
  onSelect: (effort: AgentEffort | null) => void;
}

/**
 * The effort submenu beside the model picker (V2Composer.html, "Effort
 * submenu open beside the picker"): Default, then the model's levels, the
 * selected one on surface-3 with a check. Keyboard: arrows move (wrapping),
 * Home/End jump, Enter/Space choose, Escape, ArrowLeft and Tab close and give
 * focus back to the effort row.
 *
 * @param props - Open state, row, levels, value and handlers.
 * @returns The menu, or nothing when closed.
 */
export function EffortMenu({
  open,
  onClose,
  rowRef,
  panelSelector,
  efforts,
  value,
  onSelect,
}: EffortMenuProps) {
  const surfaceRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const options: (AgentEffort | null)[] = [null, ...efforts];
  if (value !== null && !efforts.includes(value)) options.push(value);
  useBesidePosition(open, rowRef, surfaceRef, panelSelector);
  useDismiss({ open, onDismiss: onClose, floatingRef: surfaceRef, anchor: rowRef });
  useFocusReturn(open, surfaceRef, rowRef);

  useEffect(() => {
    if (!open) return;
    const selected = options.indexOf(value);
    itemRefs.current[selected === -1 ? 0 : selected]?.focus();
    // Only when opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const focusAt = (index: number): void => {
    const count = options.length;
    itemRefs.current[((index % count) + count) % count]?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = itemRefs.current.findIndex((node) => node === document.activeElement);
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusAt(current + 1);
        return;
      case 'ArrowUp':
        event.preventDefault();
        focusAt(current - 1);
        return;
      case 'Home':
        event.preventDefault();
        focusAt(0);
        return;
      case 'End':
        event.preventDefault();
        focusAt(options.length - 1);
        return;
      case 'ArrowLeft':
      case 'Tab':
        event.preventDefault();
        onClose();
        return;
      default:
    }
  };

  return (
    <Portal>
      <PopoverSurface
        ref={surfaceRef}
        role="menu"
        aria-label="Effort"
        aria-orientation="vertical"
        onKeyDown={onKeyDown}
        className="absolute z-50 flex w-[140px] flex-col p-1.5 [&:not([data-placed])]:invisible"
      >
        {options.map((effort, index) => {
          const selected = effort === value;
          return (
            <button
              key={effort ?? 'default'}
              ref={(node) => {
                itemRefs.current[index] = node;
              }}
              type="button"
              role="menuitemradio"
              aria-checked={selected}
              tabIndex={-1}
              onClick={() => {
                onSelect(effort);
              }}
              onPointerMove={(event) => {
                if (document.activeElement !== event.currentTarget) {
                  event.currentTarget.focus({ preventScroll: true });
                }
              }}
              className={cx(
                'flex h-9 w-full flex-none items-center gap-2 rounded-control border-0 pr-2.5 pl-3 text-left text-ui text-ink focus-visible:outline-offset-[-2px] mobile:h-10',
                selected ? 'bg-surface-3' : 'hov bg-transparent',
              )}
            >
              <span className="flex-1">{effortLabel(effort)}</span>
              {selected && <Icon name="check" />}
            </button>
          );
        })}
      </PopoverSurface>
    </Portal>
  );
}
