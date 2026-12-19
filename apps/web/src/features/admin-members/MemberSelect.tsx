import { cx } from '../../ui/cx';
import { DropdownTrigger } from '../../ui/DropdownTrigger';
import { Menu } from '../../ui/Menu';

/** One option of a {@link MemberSelect}. */
export interface MemberSelectOption<T extends string> {
  value: T;
  label: string;
}

/** Props of {@link MemberSelect}. */
export interface MemberSelectProps<T extends string> {
  /** Accessible name; the trigger is named `<label>: <current option>`. */
  label: string;
  value: T;
  options: readonly MemberSelectOption<T>[];
  /** Called with a different option than the current one. */
  onChange: (value: T) => void;
  disabled?: boolean;
  /** Id of a note that explains the control (a disabled role). */
  describedBy?: string;
  /** `field` (outlined, the default) or `ghost`. */
  variant?: 'field' | 'ghost';
  className?: string;
}

/**
 * The members page's select: the app's menu and select trigger (DESIGN.md
 * §8) instead of a native select, for roles and filters.
 *
 * @param props - Label, current value, options and change handler.
 * @returns The trigger and its menu.
 */
export function MemberSelect<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  describedBy,
  variant = 'field',
  className,
}: MemberSelectProps<T>) {
  const current = options.find((option) => option.value === value);
  return (
    <Menu
      label={label}
      value={value}
      placement="bottom-start"
      items={options.map((option) => ({ value: option.value, label: option.label }))}
      onSelect={(next) => {
        if (next !== value) onChange(next);
      }}
      renderTrigger={(props) => (
        <DropdownTrigger
          {...props}
          variant={variant}
          disabled={disabled}
          aria-label={`${label}: ${current?.label ?? ''}`}
          aria-describedby={describedBy}
          className={cx(
            'justify-between disabled:cursor-not-allowed disabled:opacity-60 mobile:min-h-10',
            className,
          )}
        >
          <span className="min-w-0 truncate">{current?.label ?? label}</span>
        </DropdownTrigger>
      )}
    />
  );
}
