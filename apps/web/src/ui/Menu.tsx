import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { cx } from './cx';
import { MenuItemView } from './MenuItemView';
import { PopoverSurface } from './PopoverSurface';
import { Portal } from './Portal';
import { useAnchoredPosition, type Placement } from './use-anchored-position';
import { useDismiss } from './use-dismiss';
import { useFocusReturn } from './use-focus-return';

/** One entry of a {@link Menu}. */
export interface MenuItem<T extends string> {
  /** Value reported to `onSelect`. */
  value: T;
  /** Visible text; also used by type-ahead. */
  label: string;
  /** One-line explanation under the label. */
  description?: string;
  /** Badge or icon before the label. */
  leading?: ReactNode;
  /** Shown dimmed and skipped by the keyboard. */
  disabled?: boolean;
}

/** Props a {@link Menu} hands to its trigger; spread them onto a `button`. */
export interface MenuTriggerProps {
  /** Anchor of the menu. */
  ref: RefObject<HTMLButtonElement | null>;
  /** Id, so the menu can point back at the trigger. */
  id: string;
  /** Announces a menu button. */
  'aria-haspopup': 'menu';
  /** Whether the menu is open. */
  'aria-expanded': boolean;
  /** Id of the menu while it is open. */
  'aria-controls': string | undefined;
  /** Opens or closes the menu (also fired by Enter and Space). */
  onClick: () => void;
  /** ArrowDown and ArrowUp open the menu. */
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}

/** Props of {@link Menu}. */
export interface MenuProps<T extends string> {
  /** Accessible name of the menu (for example "Approval mode"). */
  label: string;
  /** Entries, in order. */
  items: readonly MenuItem<T>[];
  /**
   * Current value. When set, entries are `menuitemradio` with `aria-checked`
   * and the selected one has the surface-3 fill; leave undefined for a plain
   * action menu.
   */
  value?: T;
  /** Called with the chosen entry's value; the menu then closes. */
  onSelect: (value: T) => void;
  /** Renders the trigger from the props it must receive. */
  renderTrigger: (props: MenuTriggerProps) => ReactNode;
  /** Preferred placement; `bottom-start` by default. */
  placement?: Placement;
  /** Size classes of the surface (it is at least as wide as the trigger). */
  className?: string;
  /** Open on first render (previews). */
  defaultOpen?: boolean;
}

/** Which entry gets focus when the menu opens. */
type OpenFocus = 'selected' | 'first' | 'last';

/** Delay after which type-ahead forgets what was typed, in milliseconds. */
const TYPEAHEAD_RESET_MS = 500;

/**
 * Menu button of SPEC.md (settings dropdowns, approval menu): a frosted list
 * anchored to its trigger. Keyboard: ArrowDown/ArrowUp on the trigger open it;
 * in the menu, arrows move (wrapping), Home/End jump, typing jumps to the
 * next entry starting with the typed text (repeating a letter cycles), Enter/Space choose, Escape and Tab
 * close. Focus goes back to the trigger on close.
 *
 * @param props - Accessible name, entries, value, select handler and trigger renderer.
 * @returns The trigger and, when open, the menu.
 */
export function Menu<T extends string>({
  label,
  items,
  value,
  onSelect,
  renderTrigger,
  placement = 'bottom-start',
  className,
  defaultOpen = false,
}: MenuProps<T>) {
  const [open, setOpen] = useState(defaultOpen);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const openFocus = useRef<OpenFocus>('selected');
  const typed = useRef({ text: '', timer: undefined as ReturnType<typeof setTimeout> | undefined });
  const baseId = useId();
  const triggerId = `${baseId}-trigger`;
  const menuId = `${baseId}-menu`;
  const radio = value !== undefined;

  useAnchoredPosition(open, triggerRef, surfaceRef, { placement, matchWidth: true });
  useDismiss({
    open,
    onDismiss: () => {
      setOpen(false);
    },
    floatingRef: surfaceRef,
    anchor: triggerRef,
  });
  useFocusReturn(open, surfaceRef, triggerRef);

  const enabledIndexes = items.flatMap((item, index) => (item.disabled === true ? [] : [index]));

  useEffect(() => {
    if (!open) return;
    const selected = items.findIndex((item) => item.value === value && item.disabled !== true);
    let index: number | undefined;
    if (openFocus.current === 'last') index = enabledIndexes.at(-1);
    else if (openFocus.current === 'first' || selected === -1) index = enabledIndexes[0];
    else index = selected;
    if (index !== undefined) itemRefs.current[index]?.focus();
    // Only when opening: later value or item changes must not move focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    const state = typed.current;
    return () => {
      clearTimeout(state.timer);
    };
  }, []);

  const openMenu = (focus: OpenFocus): void => {
    openFocus.current = focus;
    setOpen(true);
  };

  const choose = (item: MenuItem<T>): void => {
    if (item.disabled === true) return;
    setOpen(false);
    onSelect(item.value);
  };

  const focusItem = (index: number | undefined): void => {
    if (index !== undefined) itemRefs.current[index]?.focus();
  };

  const typeAhead = (key: string, current: number): void => {
    const state = typed.current;
    clearTimeout(state.timer);
    state.text += key.toLowerCase();
    state.timer = setTimeout(() => {
      state.text = '';
    }, TYPEAHEAD_RESET_MS);
    // Repeating one letter cycles through the entries starting with it; a
    // longer prefix refines the search from the current entry.
    const repeated = /^(.)\1*$/u.test(state.text);
    const prefix = repeated ? state.text.slice(0, 1) : state.text;
    const start = repeated ? current + 1 : current;
    const order = [...enabledIndexes.filter((i) => i >= start), ...enabledIndexes];
    const match = order.find((i) => items[i]?.label.toLowerCase().startsWith(prefix));
    focusItem(match);
  };

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const current = itemRefs.current.findIndex((node) => node === document.activeElement);
    const position = enabledIndexes.indexOf(current);
    const count = enabledIndexes.length;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusItem(enabledIndexes[(position + 1) % count]);
        return;
      case 'ArrowUp':
        event.preventDefault();
        focusItem(enabledIndexes[position <= 0 ? count - 1 : position - 1]);
        return;
      case 'Home':
        event.preventDefault();
        focusItem(enabledIndexes[0]);
        return;
      case 'End':
        event.preventDefault();
        focusItem(enabledIndexes.at(-1));
        return;
      case 'Enter':
      case ' ': {
        event.preventDefault();
        const item = items[current];
        if (item !== undefined) choose(item);
        return;
      }
      case 'Tab':
        event.preventDefault();
        setOpen(false);
        return;
      default:
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault();
          typeAhead(event.key, current);
        }
    }
  };

  return (
    <>
      {renderTrigger({
        ref: triggerRef,
        id: triggerId,
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        'aria-controls': open ? menuId : undefined,
        onClick: () => {
          if (open) setOpen(false);
          else openMenu('selected');
        },
        onKeyDown: (event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
          event.preventDefault();
          openMenu(event.key === 'ArrowDown' ? 'selected' : 'last');
        },
      })}
      {open && (
        <Portal>
          <PopoverSurface
            ref={surfaceRef}
            id={menuId}
            role="menu"
            aria-label={label}
            aria-orientation="vertical"
            onKeyDown={onMenuKeyDown}
            className={cx(
              'absolute z-50 flex w-max max-w-[calc(100vw-16px)] flex-col gap-px overflow-y-auto overscroll-contain p-1 [&:not([data-placed])]:invisible',
              className,
            )}
          >
            {items.map((item, index) => {
              const selected = radio && item.value === value;
              return (
                <button
                  key={item.value}
                  ref={(node) => {
                    itemRefs.current[index] = node;
                  }}
                  type="button"
                  role={radio ? 'menuitemradio' : 'menuitem'}
                  aria-checked={radio ? selected : undefined}
                  aria-disabled={item.disabled === true ? true : undefined}
                  tabIndex={-1}
                  onClick={() => {
                    choose(item);
                  }}
                  onPointerMove={(event) => {
                    if (item.disabled !== true && document.activeElement !== event.currentTarget) {
                      event.currentTarget.focus({ preventScroll: true });
                    }
                  }}
                  className={cx(
                    'group block w-full rounded-row border-0 bg-transparent p-0 focus-visible:bg-hover focus-visible:outline-offset-[-2px]',
                    item.disabled === true ? 'cursor-default' : 'hov',
                  )}
                >
                  <MenuItemView
                    label={item.label}
                    description={item.description}
                    leading={item.leading}
                    selected={selected}
                    disabled={item.disabled === true}
                  />
                </button>
              );
            })}
          </PopoverSurface>
        </Portal>
      )}
    </>
  );
}
