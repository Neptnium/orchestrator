import type { WorkspaceErrorCode, WorkspaceFile } from '@app/protocol';
import { useLayoutEffect, useMemo, useRef } from 'react';
import { Icon } from '../../../../ui/Icon';
import { HighlightedCode } from '../../code/HighlightedCode';
import { fileLanguage } from '../../code/languages';
import { binaryKindLabel, formatBytes, utf8Length } from './file-kinds';
import { PanelMessage } from './PanelMessage';

/**
 * Answers meaning the file is not there any more: they win over the content
 * read before (TanStack Query keeps the last data on a failed refetch).
 */
export const GONE_CODES: ReadonlySet<WorkspaceErrorCode | null> = new Set([
  'not_found',
  'not_a_file',
  'outside_workspace',
]);

/** A requested line of a file: a new object scrolls again to the same line. */
export type LineTarget = { line: number } | null;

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
  lineTarget: LineTarget;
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
 * The content of a file: text with line numbers in the mono font
 * (long lines scroll sideways), a notice when it is cut, a placeholder with
 * the type and size for a binary file (its bytes are never shown).
 *
 * @param props - The file, its name and the requested line.
 * @returns The content.
 */
export function FileContent({
  file,
  name,
  lineTarget,
}: {
  file: WorkspaceFile;
  name: string;
  lineTarget: LineTarget;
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
