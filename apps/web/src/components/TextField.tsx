import { useId, type InputHTMLAttributes } from 'react';

/** Classes of text inputs and text areas. */
export const INPUT_CLASSES =
  'block w-full min-h-10 rounded-md border border-zinc-300 bg-white px-3 py-2 text-base text-zinc-900 placeholder:text-zinc-400 focus-visible:border-sky-500 focus-visible:outline-2 focus-visible:outline-sky-500 disabled:opacity-60 sm:text-sm dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100';

/** Props of {@link TextField}: native input props plus a label and an error. */
export interface TextFieldProps extends InputHTMLAttributes<HTMLInputElement> {
  /** Visible label. */
  label: string;
  /** Hint shown under the input. */
  hint?: string;
  /** Validation error shown under the input, or null. */
  error?: string | null;
}

/**
 * Labeled text input with an optional hint and error message.
 *
 * @param props - Input props, label, hint and error.
 * @returns The field.
 */
export function TextField({ label, hint, error = null, ...input }: TextFieldProps) {
  const id = useId();
  const describedBy = [
    hint === undefined ? null : `${id}-hint`,
    error === null ? null : `${id}-error`,
  ]
    .filter((value) => value !== null)
    .join(' ');
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <input
        id={id}
        className={INPUT_CLASSES}
        aria-invalid={error !== null}
        aria-describedby={describedBy === '' ? undefined : describedBy}
        {...input}
      />
      {hint !== undefined && (
        <p id={`${id}-hint`} className="text-xs text-zinc-500 dark:text-zinc-400">
          {hint}
        </p>
      )}
      {error !== null && (
        <p id={`${id}-error`} className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}
