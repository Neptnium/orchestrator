import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link TooltipChip}: native div props. */
export type TooltipChipProps = ComponentPropsWithRef<'div'>;

/**
 * The tooltip chip: a short phrase on the elevated surface with a faint edge
 * and a soft shadow, radius 6, 4 × 8 padding, 12/16 ink. No arrow, no
 * dramatic lift. Purely visual.
 *
 * @param props - Native div props.
 * @returns The chip.
 */
export function TooltipChip({ className, ...rest }: TooltipChipProps) {
  return (
    <div
      className={cx(
        'w-max max-w-[240px] rounded-sm border border-line-raised bg-popover px-2 py-1 text-label text-ink shadow-popover',
        className,
      )}
      {...rest}
    />
  );
}
