import type { ReactNode } from 'react';
import { Button } from '../../../../ui/Button';
import { Icon, type IconName } from '../../../../ui/Icon';
import { Spinner } from '../../../../ui/Spinner';

/** Props of {@link ReviewMessage}. */
export interface ReviewMessageProps {
  /** Title, 14px ink. */
  title: string;
  /** Sentence under it, 13px ink-3. */
  description?: ReactNode;
  /** Icon of the 44px tile above; none while `busy`. */
  icon?: IconName;
  /** Shows a spinner instead of the icon (loading). */
  busy?: boolean;
  /** An error: announced at once (`role="alert"`), else politely (`status`). */
  alert?: boolean;
  /** Called by a Retry button; no button when absent. */
  onRetry?: () => void;
}

/**
 * A centred message filling the Review panel (loading, not available,
 * error), built like SPEC.md's empty notifications: a 44px surface-2 tile
 * with an icon, then the text.
 *
 * @param props - See {@link ReviewMessageProps}.
 * @returns The message.
 */
export function ReviewMessage({
  title,
  description,
  icon,
  busy = false,
  alert = false,
  onRetry,
}: ReviewMessageProps) {
  return (
    <div
      role={alert ? 'alert' : 'status'}
      className="m-auto flex w-full max-w-[320px] flex-col items-center gap-1.5 px-6 py-10 text-center"
    >
      {busy ? (
        <Spinner tone="idle" size={16} className="mb-2" />
      ) : (
        icon !== undefined && (
          <span className="mb-2 inline-flex size-11 items-center justify-center rounded-card bg-surface-2 text-ink-3">
            <Icon name={icon} size={18} />
          </span>
        )
      )}
      <p className="m-0 text-ui font-medium text-ink">{title}</p>
      {description !== undefined && <p className="m-0 text-secondary text-ink-3">{description}</p>}
      {onRetry !== undefined && (
        <Button
          icon="refresh"
          onClick={onRetry}
          className="mt-3 border border-line-raised! bg-surface! mobile:h-10"
        >
          Retry
        </Button>
      )}
    </div>
  );
}
