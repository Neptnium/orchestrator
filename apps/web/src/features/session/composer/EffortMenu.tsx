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
  /**
   * The Ultracode switch under the levels, when the model takes it; absent:
   * not offered. Flipping it keeps the menu open.
   */
  ultracode?: { checked: boolean; onChange: (checked: boolean) => void };
}

/** Tooltip of the Ultracode switch. */
export const ULTRACODE_HINT = 'Claude Code’s own workflows, at any effort level';

/**
 * The effort submenu beside the model picker (V2Composer.html, "Effort
 * submenu open beside the picker"): Default, then the model's levels, the
 * selected one on surface-3 with a check, then the Ultracode switch when the
 * model takes it (as agent-orchestrator's picker). Keyboard: arrows move (wrapping),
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
  ultracode,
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

  const count = options.length + (ultracode === undefined ? 0 : 1);
  const focusAt = (index: number): void => {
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
        focusAt(count - 1);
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
        className={cx(
          'absolute z-50 flex flex-col p-1.5 [&:not([data-placed])]:invisible',
          ultracode === undefined ? 'w-[140px]' : 'w-[184px]',
        )}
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
        {ultracode !== undefined && (
          <>
            <div role="separator" className="mx-[-6px] my-1 h-px flex-none bg-line" />
            <button
              ref={(node) => {
                itemRefs.current[options.length] = node;
              }}
              type="button"
              role="menuitemcheckbox"
              aria-checked={ultracode.checked}
              tabIndex={-1}
              title={ULTRACODE_HINT}
              onClick={() => {
                ultracode.onChange(!ultracode.checked);
              }}
              onPointerMove={(event) => {
                if (document.activeElement !== event.currentTarget) {
                  event.currentTarget.focus({ preventScroll: true });
                }
              }}
              className="hov flex h-9 w-full flex-none items-center justify-between gap-4 rounded-control border-0 bg-transparent pr-2 pl-3 text-left text-ui text-ink focus-visible:outline-offset-[-2px] mobile:h-10"
            >
              <span>Ultracode</span>
              {/* The look of the small `Toggle`; the row is the control. */}
              <span
                aria-hidden="true"
                className={cx(
                  'inline-flex h-5 w-[34px] flex-none items-center rounded-pill p-0.5 shadow-[inset_0_1px_2px_rgba(0,0,0,0.18)] transition-colors duration-normal ease-out motion-reduce:transition-none',
                  ultracode.checked ? 'bg-accent' : 'bg-control-off',
                )}
              >
                <span
                  className={cx(
                    'block size-4 rounded-full shadow-raised transition-transform duration-normal ease-out motion-reduce:transition-none',
                    ultracode.checked ? 'translate-x-3.5 bg-on-light' : 'bg-ink',
                  )}
                />
              </span>
            </button>
          </>
        )}
      </PopoverSurface>
    </Portal>
  );
}
