import type { ComponentPropsWithRef } from 'react';
import { cx } from './cx';
import { Icon } from './Icon';

/** Props of {@link SearchField}. */
export interface SearchFieldProps extends Omit<ComponentPropsWithRef<'input'>, 'type'> {
  /** Accessible name of the input (there is no visible label; the placeholder is not one). */
  label: string;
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
export function SearchField({ label, className, ...input }: SearchFieldProps) {
  return (
    <label
      className={cx(
        'flex h-[34px] w-[280px] min-w-0 items-center gap-2 rounded-[9px] border border-input-stroke bg-field px-2.5 text-ink-3 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-focus',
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
