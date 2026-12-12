import type { ReactNode } from 'react';
import { Button } from '../../../../ui/Button';
import { Icon, type IconName } from '../../../../ui/Icon';
import { Spinner } from '../../../../ui/Spinner';

/** Props of {@link PanelMessage}. */
export interface PanelMessageProps {
  /** Title, 14px ink. */
  title: string;
  /** Sentence under it, 13px ink-3. */
  description?: ReactNode;
  /** Icon of the 44px tile above (SPEC's empty notifications); none while `busy`. */
  icon?: IconName;
  /** Shows a spinner instead of the icon (loading). */
  busy?: boolean;
  /** An error: announced at once (`role="alert"`), else politely (`status`). */
  alert?: boolean;
  /** Called by a Retry button; no button when absent. */
  onRetry?: () => void;
  /** Extra action after the retry (a link back). */
  action?: ReactNode;
}

/**
 * A centred message in the files panel: loading, empty, ended, error. Built
 * like SPEC.md's empty notifications: a 44px surface-2 tile with an icon,
 * then the text.
 *
 * @param props - See {@link PanelMessageProps}.
 * @returns The message.
 */
export function PanelMessage({
  title,
  description,
  icon,
  busy = false,
  alert = false,
  onRetry,
  action,
}: PanelMessageProps) {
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
      {(onRetry !== undefined || action !== undefined) && (
        <div className="mt-3 flex items-center gap-2">
          {onRetry !== undefined && (
            <Button
              icon="refresh"
              onClick={onRetry}
              className="border border-line-raised! bg-surface! mobile:h-10"
            >
              Retry
            </Button>
          )}
          {action}
        </div>
      )}
    </div>
  );
}
