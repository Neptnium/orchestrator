import type { ComponentPropsWithRef, ReactNode } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/**
 * Look of a {@link DropdownTrigger}: `field` is the secondary button's filled
 * surface (settings rows, agent picker), `ghost` the borderless ink-2 one of
 * the composer's approval menu, whose hover is a surface.
 */
export type DropdownTriggerVariant = 'field' | 'ghost';

/** Classes of each variant, including the open (`aria-expanded`) look: the pressed surface. */
const VARIANT_CLASSES: Record<DropdownTriggerVariant, string> = {
  field: 'v2-raised gap-2 border px-2.5 text-ink [--raised:var(--color-surface-2)]',
  ghost: 'hov gap-1.5 border-0 bg-transparent px-2 text-ink-2 aria-expanded:bg-hover',
};

/** Props of {@link DropdownTrigger}. */
export interface DropdownTriggerProps extends ComponentPropsWithRef<'button'> {
  /** Look; `field` by default. */
  variant?: DropdownTriggerVariant;
  /** Badge or icon before the text. */
  leading?: ReactNode;
}

/**
 * Button that opens a menu: 32px, radius 8, current value, chevron-down 14px
 * ink-3. Spread the trigger props a `Menu` hands out onto it.
 *
 * @param props - Native button props, variant and leading element. `type`
 *   defaults to `button`.
 * @returns The button.
 */
export function DropdownTrigger({
  variant = 'field',
  leading,
  type = 'button',
  className,
  children,
  ...rest
}: DropdownTriggerProps) {
  return (
    <button
      type={type}
      className={cx(
        'inline-flex h-control flex-none items-center rounded-control text-ui whitespace-nowrap',
        VARIANT_CLASSES[variant],
        className,
      )}
      {...rest}
    >
      {leading}
      {children}
      <Icon name="chevron-down" size={14} className="text-ink-3" />
    </button>
  );
}
