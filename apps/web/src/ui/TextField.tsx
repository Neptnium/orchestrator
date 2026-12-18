import { useId, type ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/** Props of {@link TextField}. */
export interface TextFieldProps extends ComponentPropsWithRef<'input'> {
  /** Label; shown above the input unless `hideLabel`. */
  label: string;
  /** Keep the label for screen readers only. */
  hideLabel?: boolean;
  /** Help text under the input, 12px ink-3. */
  hint?: string;
  /** Error under the input, 12px red; also marks the input invalid. */
  error?: string | null;
}

/**
 * Labelled text input of SPEC.md: surface fill, a high-contrast border, radius 8,
 * 34px, 14px text, ink-3 placeholder. Label, hint and error styles are derived.
 *
 * @param props - Native input props, label, hint and error.
 * @returns The field.
 */
export function TextField({
  label,
  hideLabel = false,
  hint,
  error = null,
  id,
  className,
  ...input
}: TextFieldProps) {
  const generated = useId();
  const inputId = id ?? generated;
  const hintId = hint === undefined ? undefined : `${inputId}-hint`;
  const errorId = error === null ? undefined : `${inputId}-error`;
  const describedBy = [hintId, errorId].filter((part) => part !== undefined).join(' ');
  return (
    <div className={cx('flex min-w-0 flex-col gap-1.5', className)}>
      <label
        htmlFor={inputId}
        className={hideLabel ? 'v2-sr-only' : 'text-secondary font-medium text-ink-2'}
      >
        {label}
      </label>
      <input
        id={inputId}
        aria-invalid={error === null ? undefined : true}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        className={cx(
          'h-control w-full min-w-0 rounded-control border bg-field px-2.5 text-ui text-ink transition-colors duration-fast ease-out placeholder:text-ink-3 hover:not-disabled:bg-hover disabled:text-ink-4 disabled:opacity-50 motion-reduce:transition-none',
          error === null ? 'border-input-stroke' : 'border-red',
        )}
        {...input}
      />
      {hint !== undefined && (
        <p id={hintId} className="m-0 text-meta text-ink-3">
          {hint}
        </p>
      )}
      {error !== null && (
        <p id={errorId} className="m-0 text-meta text-red">
          {error}
        </p>
      )}
    </div>
  );
}
