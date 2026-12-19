import { useId, type ChangeEvent, type ReactNode } from 'react';

/** Props of {@link SelectField}. */
export interface SelectFieldProps {
  /** Visible label, above the control. */
  label: string;
  /** Selected option value. */
  value: string;
  /** Called with the newly selected value. */
  onChange: (value: string) => void;
  /** Whether the control is disabled. */
  disabled?: boolean;
  /** The `option` elements. */
  children: ReactNode;
}

/**
 * A labelled native select, styled as the audit log's filters (40px tall on
 * phones).
 *
 * @param props - Label, value, handler and options.
 * @returns The field.
 */
export function SelectField({ label, value, onChange, disabled, children }: SelectFieldProps) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-secondary font-medium text-ink-2">
        {label}
      </label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        onChange={(event: ChangeEvent<HTMLSelectElement>) => {
          onChange(event.target.value);
        }}
        className="h-[34px] min-w-0 rounded-control border border-input-stroke bg-surface px-2 text-ui text-ink disabled:text-ink-4 mobile:min-h-10"
      >
        {children}
      </select>
    </div>
  );
}
