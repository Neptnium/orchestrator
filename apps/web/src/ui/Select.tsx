import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/** Props of {@link Select}. */
export interface SelectProps extends ComponentPropsWithRef<'select'> {
  /** Classes of the wrapper (width, grid placement); `className` styles the control. */
  wrapperClassName?: string;
}

/**
 * The app's select trigger (DESIGN.md §8, "Inputs, dropdowns"): a native
 * select, so keyboard, screen readers and phones keep their own picker,
 * drawn like {@link DropdownTrigger}'s `field` look (raised secondary
 * surface, control radius, chevron second). 40px tall on phones.
 *
 * @param props - Native select props and the wrapper's classes.
 * @returns The select.
 */
export function Select({ wrapperClassName, className, children, ...rest }: SelectProps) {
  return (
    <span className={cx('relative inline-flex min-w-0', wrapperClassName)}>
      <select
        data-ui="select"
        className={cx(
          'v2-raised h-control w-full min-w-0 appearance-none rounded-control border pr-8 pl-2.5 text-ui text-ink [--raised:var(--color-surface-2)] disabled:text-ink-4 mobile:min-h-10',
          className,
        )}
        {...rest}
      >
        {children}
      </select>
      <Icon
        name="chevron-down"
        size={14}
        className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-ink-3"
      />
    </span>
  );
}
