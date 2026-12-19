import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Size of a {@link Toggle}: `md` is SPEC's 40 × 24, `sm` the 34 × 20 of dense dialogs (derived). */
export type ToggleSize = 'md' | 'sm';

/** Track, knob and knob travel classes of each size. */
const SIZES: Record<ToggleSize, { track: string; knob: string; on: string }> = {
  md: { track: 'h-6 w-10', knob: 'size-5', on: 'translate-x-4' },
  sm: { track: 'h-5 w-[34px]', knob: 'size-4', on: 'translate-x-3.5' },
};

/** Props of {@link Toggle}. */
export interface ToggleProps extends Omit<
  ComponentPropsWithRef<'button'>,
  'onChange' | 'role' | 'children' | 'aria-checked'
> {
  /** Whether the switch is on. */
  checked: boolean;
  /** Called with the new value when the user flips the switch. */
  onCheckedChange: (checked: boolean) => void;
  /**
   * Accessible name. Omit it only when `aria-labelledby` points at a visible
   * label (a settings row does that).
   */
  label?: string;
  /** Expand the phone target to 52 × 44 around the track. */
  touchTarget?: boolean;
  /** Size; `md` by default. */
  size?: ToggleSize;
}

/**
 * On/off switch of SPEC.md: a real `button` with `role="switch"` and
 * `aria-checked`, so Space and Enter flip it. On: accent track, knob on the
 * right in the accent's ink. Off: the control-off track, ink knob on the left.
 * The track is inset-shaded and the knob slides; press feedback is the
 * surface only.
 *
 * @param props - Checked state, change handler, accessible name, size and
 *   native button props.
 * @returns The switch.
 */
export function Toggle({
  checked,
  onCheckedChange,
  label,
  size = 'md',
  touchTarget = false,
  type = 'button',
  className,
  onClick,
  ...rest
}: ToggleProps) {
  const dims = SIZES[size];
  return (
    <button
      type={type}
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onCheckedChange(!checked);
      }}
      className={cx(
        'inline-flex flex-none items-center justify-center rounded-pill border-0 bg-transparent p-0 disabled:opacity-50',
        touchTarget && 'mobile:h-11 mobile:w-13',
        className,
      )}
      {...rest}
    >
      <span
        aria-hidden="true"
        className={cx(
          'inline-flex flex-none items-center rounded-pill p-0.5 shadow-[inset_0_1px_2px_rgba(0,0,0,0.18)] transition-colors duration-normal ease-out motion-reduce:transition-none',
          dims.track,
          checked ? 'bg-accent' : 'bg-control-off',
        )}
      >
        <span
          className={cx(
            'block rounded-full shadow-raised transition-transform duration-normal ease-out motion-reduce:transition-none',
            dims.knob,
            checked ? cx('bg-on-light', dims.on) : 'bg-ink',
          )}
        />
      </span>
    </button>
  );
}
