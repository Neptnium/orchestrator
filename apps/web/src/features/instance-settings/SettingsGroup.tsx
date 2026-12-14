import { useId, type ReactNode } from 'react';
import { cx } from '../../ui/cx';

/**
 * Groups related settings rows or a multi-field editor in a rounded card.
 * @param props - Group title, settings and optional inner layout classes.
 * @returns The titled settings group.
 */
export function SettingsGroup({
  title,
  children,
  className,
}: {
  title: string;
  children: ReactNode;
  className?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex min-w-0 flex-col gap-2.5">
      <h3 id={id} className="m-0 px-4 text-[15px] font-semibold text-ink">
        {title}
      </h3>
      <div
        className={cx(
          'min-w-0 rounded-card border border-line bg-surface px-4 [&>:last-child]:border-b-0',
          className,
        )}
      >
        {children}
      </div>
    </section>
  );
}
