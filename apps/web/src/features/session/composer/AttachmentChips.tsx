import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import { IconButton } from '../../../ui/IconButton';
import { formatBytes, type AttachmentDraft } from './attachments';

/** Props of {@link AttachmentChips}. */
export interface AttachmentChipsProps {
  /** Attached files, in order. */
  drafts: readonly AttachmentDraft[];
  /** Removes a file (aborting its upload). */
  onRemove: (key: string) => void;
  /** Uploads a failed file again. */
  onRetry: (key: string) => void;
  /** Keys of the files a prompt on its way carries: they cannot be removed. */
  locked?: ReadonlySet<string>;
}

/**
 * The files attached to the message, above the text: one surface-2 chip per
 * file (SPEC.md's neutral chip, at control height) with the name (ellipsis),
 * the size or the upload progress (percentage and a 2px blue bar), retry
 * when the upload failed (red icon, reason in the title), and remove
 * (disabled for a file a prompt on its way carries).
 *
 * @param props - Files and handlers.
 * @returns The list, or nothing without files.
 */
export function AttachmentChips({ drafts, onRemove, onRetry, locked }: AttachmentChipsProps) {
  if (drafts.length === 0) return null;
  return (
    <ul
      aria-label="Attached files"
      className="m-0 flex list-none flex-wrap content-start gap-1.5 p-0 mobile:max-h-[min(11rem,calc(var(--session-viewport-height,100dvh)*0.22))] mobile:overflow-y-auto mobile:overscroll-contain"
    >
      {drafts.map((draft) => {
        const percent = Math.round(draft.progress * 100);
        const failed = draft.status === 'failed';
        return (
          <li
            key={draft.key}
            title={failed ? `${draft.name}: ${draft.error ?? 'upload failed'}` : draft.name}
            className={cx(
              'relative flex h-8 max-w-[260px] min-w-0 items-center gap-2 overflow-hidden rounded-control bg-surface-2 pr-1 pl-2.5 text-secondary text-ink-2 mobile:h-10',
              failed && 'shadow-[inset_0_0_0_1px_var(--color-red)]',
            )}
          >
            <Icon
              name={failed ? 'info' : 'file'}
              size={14}
              className={cx('flex-none', failed ? 'text-red' : 'text-ink-3')}
            />
            <span className="clip min-w-0">{draft.name}</span>
            <span className="num flex-none text-ink-3">
              {draft.status === 'uploading'
                ? `${percent}%`
                : failed
                  ? 'Failed'
                  : formatBytes(draft.ref?.size ?? draft.size)}
            </span>
            {failed && <span className="v2-sr-only">{draft.error}</span>}
            {failed && (
              <IconButton
                icon="refresh"
                size={24}
                iconSize={13}
                muted
                label={`Retry uploading ${draft.name}`}
                onClick={() => {
                  onRetry(draft.key);
                }}
                className="focus-visible:outline-offset-[-2px] mobile:size-10"
              />
            )}
            <IconButton
              icon="x"
              size={24}
              iconSize={13}
              muted
              label={`Remove ${draft.name}`}
              disabled={locked?.has(draft.key) === true}
              onClick={() => {
                onRemove(draft.key);
              }}
              className="focus-visible:outline-offset-[-2px] mobile:size-10"
            />
            {draft.status === 'uploading' && (
              <span
                role="progressbar"
                aria-label={`Uploading ${draft.name}`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="absolute inset-x-0 bottom-0 h-0.5 bg-line"
              >
                <span
                  className="block h-full bg-blue transition-[width] motion-reduce:transition-none"
                  style={{ width: `${percent}%` }}
                />
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
