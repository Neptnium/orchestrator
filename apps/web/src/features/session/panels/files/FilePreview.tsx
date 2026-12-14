import {
  parentWorkspacePath,
  type WorkspaceErrorCode,
  type WorkspaceFile,
  type WorkspacePath,
} from '@app/protocol';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent } from 'react';
import { cx } from '../../../../ui/cx';
import { Icon } from '../../../../ui/Icon';
import { IconButton } from '../../../../ui/IconButton';
import { TONE_TEXT_CLASS } from '../../../../ui/tone';
import { Tooltip } from '../../../../ui/Tooltip';
import { HighlightedCode } from '../../code/HighlightedCode';
import { fileLanguage } from '../../code/languages';
import type { FilesViewState } from './files-view';
import { binaryKindLabel, formatBytes, gitMark, utf8Length } from './file-kinds';
import { PanelMessage } from './PanelMessage';
import { workspaceErrorCode } from './api';
import { workspaceFileQuery } from './queries';
import { describeWorkspaceError } from './workspace-errors';

/**
 * Answers meaning the file is not there any more: they win over the content
 * read before (TanStack Query keeps the last data on a failed refetch).
 */
const GONE_CODES: ReadonlySet<WorkspaceErrorCode | null> = new Set([
  'not_found',
  'not_a_file',
  'outside_workspace',
]);

/** Props of {@link FilePreview}. */
export interface FilePreviewProps {
  /** Session id. */
  sessionId: string;
  /** The file. */
  path: WorkspacePath;
  /** Requested line in this file, or null when opened from the tree. */
  lineTarget?: FilesViewState['lineTarget'];
  /** Whether the workspace can be read. */
  readable: boolean;
  /** Whether to refetch a cached preview when opening a sleeping workspace. */
  wakeOnMount?: boolean;
  /** Goes back to the tree. */
  onBack: () => void;
}

function codeLineCount(text: string): number {
  let count = text.endsWith('\n') ? 0 : 1;
  for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) {
    count += 1;
  }
  return count;
}

function TextPreview({
  text,
  name,
  lineTarget,
}: {
  text: string;
  name: string;
  lineTarget: FilesViewState['lineTarget'];
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const marker = useRef<HTMLSpanElement>(null);
  const count = useMemo(() => codeLineCount(text), [text]);
  const numbers = useMemo(
    () => Array.from({ length: count }, (_, index) => index + 1).join('\n'),
    [count],
  );
  const line = lineTarget?.line;
  const selected = line !== undefined && line <= count ? line : undefined;
  useLayoutEffect(() => {
    const viewport = scroll.current;
    const target = marker.current;
    if (viewport === null || target === null) return;
    viewport.scrollTop = Math.max(
      0,
      target.offsetTop - (viewport.clientHeight - target.offsetHeight) / 2,
    );
  }, [lineTarget, selected]);

  return (
    <div
      ref={scroll}
      role="region"
      aria-label={`Content of ${name}${selected === undefined ? '' : `, line ${selected}`}`}
      tabIndex={0}
      className="min-h-0 flex-1 overflow-auto outline-offset-[-2px]"
    >
      <div className="relative flex min-w-max py-3 mono text-code">
        {selected !== undefined && (
          <span
            ref={marker}
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 h-[var(--text-code--line-height)] bg-code-bg"
            style={{ top: `calc(0.75rem + ${selected - 1} * var(--text-code--line-height))` }}
          />
        )}
        <pre
          aria-hidden="true"
          className="relative m-0 flex-none px-3 text-right text-ink-4 select-none num"
        >
          {numbers}
        </pre>
        <pre className="relative m-0 pr-5 pl-1 text-ink">
          <HighlightedCode text={text} language={fileLanguage(name)} />
        </pre>
      </div>
    </div>
  );
}

/**
 * The content of a previewed file: text with line numbers in the mono font
 * (long lines scroll sideways), a notice when it is cut, a placeholder with
 * the type and size for a binary file (its bytes are never shown).
 *
 * @param props - The file, its name and the requested line.
 * @returns The content.
 */
function PreviewBody({
  file,
  name,
  lineTarget,
}: {
  file: WorkspaceFile;
  name: string;
  lineTarget: FilesViewState['lineTarget'];
}) {
  if (file.kind === 'binary' || file.content === null) {
    return (
      <PanelMessage
        icon="file"
        title="Binary file"
        description={
          <>
            {binaryKindLabel(name)} · <span className="num">{formatBytes(file.size)}</span>
            <br />
            Its content is not shown.
          </>
        }
      />
    );
  }
  if (file.content === '') {
    return <PanelMessage icon="file" title="Empty file" description="This file has no content." />;
  }
  return (
    <>
      {file.truncated && (
        <p className="mx-3 mt-3 mb-0 flex flex-none items-start gap-2 rounded-control border border-line bg-surface px-3 py-2 text-secondary text-ink-2">
          <Icon name="info" size={14} className="mt-0.5 flex-none text-ink-3" />
          <span>
            Showing the first <span className="num">{formatBytes(utf8Length(file.content))}</span>{' '}
            of <span className="num">{formatBytes(file.size)}</span>. The rest is not loaded.
          </span>
        </p>
      )}
      <TextPreview text={file.content} name={name} lineTarget={lineTarget} />
    </>
  );
}

/**
 * The preview of one file, in place of the tree (the panel is too narrow for
 * both): a header with a back control, the file's name, folder, git mark and
 * size, then its content. Escape goes back too; focus moves to the back
 * control when it opens.
 *
 * @param props - See {@link FilePreviewProps}.
 * @returns The preview.
 */
export function FilePreview({
  sessionId,
  path,
  lineTarget = null,
  readable,
  wakeOnMount = false,
  onBack,
}: FilePreviewProps) {
  const {
    data: lastRead,
    error,
    isPending,
    refetch,
  } = useQuery({
    ...workspaceFileQuery(sessionId, path, readable),
    refetchOnMount: wakeOnMount ? 'always' : true,
  });
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backRef.current?.focus();
  }, []);

  // A file that is gone (or no longer a file) hides the last content read.
  const gone = error !== null && GONE_CODES.has(workspaceErrorCode(error));
  const file = gone ? undefined : lastRead;
  const name = path.slice(path.lastIndexOf('/') + 1);
  const folder = parentWorkspacePath(path) ?? '';
  const mark = gitMark(file?.git ?? null);
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    // Handled here: the sheet around the panel does not close as well.
    event.preventDefault();
    onBack();
  };

  let body;
  if (file !== undefined) body = <PreviewBody file={file} name={name} lineTarget={lineTarget} />;
  else if (error !== null) {
    const problem = describeWorkspaceError(error, 'file');
    body = (
      <PanelMessage
        alert
        icon="file"
        title={problem.title}
        description={problem.description}
        onRetry={
          problem.retry
            ? () => {
                void refetch();
              }
            : undefined
        }
      />
    );
  } else if (isPending) body = <PanelMessage busy title="Loading the file…" />;

  return (
    <section
      aria-label={`Preview of ${name}`}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-1 flex-col"
    >
      <header className="flex h-14 flex-none items-center gap-2 border-b border-line pr-4 pl-2.5">
        <Tooltip content="Back to files" placement="bottom-start">
          {(tooltip) => (
            <IconButton
              {...tooltip}
              ref={backRef}
              icon="arrow-left"
              label="Back to files"
              onClick={onBack}
              className="mobile:size-10"
            />
          )}
        </Tooltip>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="m-0 clip min-w-0 text-ui font-medium text-ink" title={path}>
              {name}
            </h2>
            {mark !== null && (
              <span
                title={mark.label}
                className={cx('mono flex-none text-meta font-medium', TONE_TEXT_CLASS[mark.tone])}
              >
                {mark.letter}
                <span className="v2-sr-only"> ({mark.label.toLowerCase()})</span>
              </span>
            )}
          </div>
          <p className="m-0 flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
            <span className="mono clip min-w-0" title={folder === '' ? undefined : folder}>
              {folder === '' ? 'Workspace root' : folder}
            </span>
            {file !== undefined && (
              <>
                <span aria-hidden="true">·</span>
                <span className="num flex-none">{formatBytes(file.size)}</span>
              </>
            )}
          </p>
        </div>
      </header>
      {body}
    </section>
  );
}
