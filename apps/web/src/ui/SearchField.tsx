import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/** Props of {@link SearchField}. */
export interface SearchFieldProps extends Omit<ComponentPropsWithRef<'input'>, 'type'> {
  /** Accessible name of the input (there is no visible label; the placeholder is not one). */
  label: string;
  /** Size of the top bar field (default) or the model picker input. */
  variant?: 'toolbar' | 'picker';
}

/**
 * Search field of SPEC.md's top bar: 280 × 34, 5% white fill, high-contrast
 * border, radius 9, search icon, 14px input. The whole field shows the focus
 * outline while the input has focus.
 *
 * @param props - Native input props (except `type`) and accessible name;
 *   `className` sizes the field (280px wide by default).
 * @returns The field.
 */
export function SearchField({ label, variant = 'toolbar', className, ...input }: SearchFieldProps) {
  return (
    <label
      className={cx(
        'flex min-w-0 items-center gap-2 rounded-control border border-input-stroke text-ink-3 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus',
        variant === 'picker'
          ? 'h-9 w-full flex-none bg-field px-3 mobile:h-10'
          : 'h-control w-[280px] bg-field px-2.5',
        className,
      )}
    >
      <Icon name="search" />
      <input
        type="search"
        aria-label={label}
        className="h-full min-w-0 flex-1 border-0 bg-transparent text-ui text-ink outline-none placeholder:text-ink-3 focus-visible:outline-none"
        {...input}
      />
    </label>
  );
}
