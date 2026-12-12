import type { ChangedFile } from '@app/protocol';
import { cx } from '../../../ui/cx';
import { Icon } from '../../../ui/Icon';
import type { FilesChangedItem } from './items';
import { splitPath } from './labels';
import { LineCounts } from './LineCounts';

/** What a screen reader hears after a file's path, by change. */
const CHANGE_LABELS: Record<ChangedFile['change'], string> = {
  added: 'added',
  modified: 'modified',
  deleted: 'deleted',
  renamed: 'renamed',
};

/**
 * One changed file: file icon, folder part ink-3 then name ink, its line
 * counts right. A deleted file's name is struck through; a renamed one says
 * where it came from on hover.
 *
 * @param props - The file.
 * @returns The row.
 */
function FileRow({ file }: { file: ChangedFile }) {
  const { dir, name } = splitPath(file.path);
  const title =
    file.previousPath === null ? file.path : `${file.previousPath} → ${file.path} (renamed)`;
  return (
    <li title={title} className="flex h-10 items-center gap-2.5 px-4 text-ink">
      <Icon name="file" className="flex-none text-ink-3" />
      <span className="flex min-w-0 flex-1 text-ui">
        <span className="clip min-w-0 text-ink-3">{dir}</span>
        <span
          className={cx(
            'clip max-w-full flex-none',
            file.change === 'deleted' && 'text-ink-3 line-through decoration-white/25',
          )}
        >
          {name}
        </span>
        <span className="sr-only">, {CHANGE_LABELS[file.change]}</span>
      </span>
      <LineCounts added={file.added} removed={file.removed} />
    </li>
  );
}

/** Props of {@link FilesCard}. */
export interface FilesCardProps {
  /** The files a turn changed. */
  item: FilesChangedItem;
  /** Opens the Review panel; null when there is no Review panel (no link then). */
  onReview: (() => void) | null;
}

/**
 * The files a turn changed (SPEC.md "Files changed card"): "3 files
 * changed" with a "Review" link when a Review panel exists, then a row per
 * file with its line counts, and how many more files the event did not
 * list.
 *
 * @param props - The files and the Review target.
 * @returns The card.
 */
export function FilesCard({ item, onReview }: FilesCardProps) {
  const more = item.totalFiles - item.files.length;
  const heading = `${item.totalFiles} ${item.totalFiles === 1 ? 'file' : 'files'} changed`;
  return (
    <section
      aria-label={heading}
      className="rounded-card border border-line bg-surface pt-0.5 pb-1.5"
    >
      <div className="flex h-11 items-center gap-2 px-4">
        <span className="text-ui text-ink-2">{heading}</span>
        {onReview !== null && (
          <button
            type="button"
            onClick={onReview}
            className="hov ml-auto inline-flex h-7 items-center rounded-chip border-0 bg-transparent px-2 text-ui text-ink-2 mobile:h-10"
          >
            Review
          </button>
        )}
      </div>
      <ul className="m-0 list-none p-0">
        {item.files.map((file) => (
          <FileRow key={file.path} file={file} />
        ))}
        {more > 0 && (
          <li className="flex h-10 items-center px-4 text-ui text-ink-3">
            and {more} more {more === 1 ? 'file' : 'files'}
          </li>
        )}
      </ul>
    </section>
  );
}
