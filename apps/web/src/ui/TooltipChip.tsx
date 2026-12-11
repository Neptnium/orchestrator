import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link TooltipChip}: native div props. */
export type TooltipChipProps = ComponentPropsWithRef<'div'>;

/**
 * The small popover chip of SPEC.md's model picker ("Codex" under a hovered
 * tile): popover tint, frost and border, radius 8, 4 × 8 padding, 12/16 ink
 * (sizes derived; SPEC names the chip but not its metrics). Purely visual.
 *
 * @param props - Native div props.
 * @returns The chip.
 */
export function TooltipChip({ className, ...rest }: TooltipChipProps) {
  return (
    <div
      className={cx(
        'frost w-max max-w-[240px] rounded-control border border-line-raised bg-popover px-2 py-1 text-meta text-ink shadow-popover',
        className,
      )}
      {...rest}
    />
  );
}
