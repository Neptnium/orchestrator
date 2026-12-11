import { useId, type ReactNode } from 'react';
import { cx } from './cx';

/** Ids a {@link SettingsRow} hands to its control, so the control is named by the row's text. */
export interface SettingsRowIds {
  /** Id of the label; use as the control's `aria-labelledby`. */
  labelId: string;
  /** Id of the description when there is one; use as `aria-describedby`. */
  descriptionId: string | undefined;
}

/** Props of {@link SettingsRow}. */
export interface SettingsRowProps {
  /** Setting name, 14px ink. */
  label: string;
  /** Explanation under the name, 13/18 ink-3. */
  description?: string;
  /** Renders the control (toggle, dropdown) from the label and description ids. */
  control: (ids: SettingsRowIds) => ReactNode;
  /** Extra classes. */
  className?: string;
}

/**
 * Settings row of SPEC.md: at least 56px tall, hairline underneath, name and
 * optional description on the left, control pushed to the right.
 *
 * @param props - Label, description and control renderer.
 * @returns The row.
 */
export function SettingsRow({ label, description, control, className }: SettingsRowProps) {
  const id = useId();
  const labelId = `${id}-label`;
  const descriptionId = description === undefined ? undefined : `${id}-description`;
  return (
    <div className={cx('flex min-h-14 items-center gap-4 border-b border-line py-2.5', className)}>
      <div className="flex min-w-0 flex-col">
        <span id={labelId} className="text-ui text-ink">
          {label}
        </span>
        {description !== undefined && (
          <span id={descriptionId} className="text-secondary text-ink-3">
            {description}
          </span>
        )}
      </div>
      <div className="ml-auto flex flex-none items-center">
        {control({ labelId, descriptionId })}
      </div>
    </div>
  );
}
