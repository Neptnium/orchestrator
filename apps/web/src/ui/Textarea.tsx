import { useId, type ComponentPropsWithRef } from 'react';
import { cx } from './cx';

/**
 * Look of a {@link Textarea}: `field` is a bordered form field (settings,
 * scripts), `bare` the borderless 15/24 text area of the composer, whose
 * container draws the frame.
 */
export type TextareaVariant = 'field' | 'bare';

/** Props of {@link Textarea}. */
export interface TextareaProps extends ComponentPropsWithRef<'textarea'> {
  /** Label; shown above a `field`, screen-reader only for `bare` or with `hideLabel`. */
  label: string;
  /** Keep the label for screen readers only. */
  hideLabel?: boolean;
  /** Look; `field` by default. */
  variant?: TextareaVariant;
}

/** Classes of each variant. */
const VARIANT_CLASSES: Record<TextareaVariant, string> = {
  field:
    'min-h-20 rounded-control border border-input-stroke bg-surface px-2.5 py-2 text-ui resize-y',
  bare: 'resize-none border-0 bg-transparent p-0 text-chat outline-none focus-visible:outline-none',
};

/**
 * Labelled multi-line text input.
 *
 * @param props - Native textarea props, label and variant.
 * @returns The field.
 */
export function Textarea({
  label,
  hideLabel = false,
  variant = 'field',
  id,
  className,
  ...textarea
}: TextareaProps) {
  const generated = useId();
  const textareaId = id ?? generated;
  const labelHidden = hideLabel || variant === 'bare';
  return (
    <div className={cx('flex min-w-0 flex-col gap-1.5', className)}>
      <label
        htmlFor={textareaId}
        className={labelHidden ? 'v2-sr-only' : 'text-secondary font-medium text-ink-2'}
      >
        {label}
      </label>
      <textarea
        id={textareaId}
        className={cx(
          'block w-full min-w-0 text-ink placeholder:text-ink-3 disabled:text-ink-4',
          VARIANT_CLASSES[variant],
        )}
        {...textarea}
      />
    </div>
  );
}
