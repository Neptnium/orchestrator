import type { ContextType, ReactNode } from 'react';
import { Chip } from '../../../ui/Chip';
import { TONE_TEXT_CLASS } from '../../../ui/tone';
import { fileGlyph } from '../panels/files/file-kinds';
import type { OpenWorkspaceFile } from '../panels/files/use-open-in-files';
import { ChatFileLinks, useLoadedFilePath } from '../timeline/file-links';
import { parseFileReference, type FileReference } from '../timeline/file-reference';
import { codeSpanColor } from './colors';
import { safeMarkdownHref } from './policy';

/** The conversation's file opener, or null where paths are not links. */
export type FileLinks = ContextType<typeof ChatFileLinks>;

/** Classes of a link in running text. */
export const LINK_CLASS = 'text-code-ink underline underline-offset-2 [overflow-wrap:anywhere]';

/**
 * A link to another site: opens in a new tab, tells the site nothing about
 * the page it came from, and gives the opened page no handle on this one.
 *
 * @param props - Destination, optional tooltip and content.
 * @returns The anchor, or the content alone when the destination is not
 *   HTTP, HTTPS or email.
 */
export function MarkdownLink({
  href,
  title,
  children,
}: {
  href: string;
  title?: string;
  children: ReactNode;
}) {
  const safe = safeMarkdownHref(href);
  return safe === null ? (
    children
  ) : (
    <a href={safe} title={title} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>
      {children}
    </a>
  );
}

/**
 * A workspace file as a chip that opens it in the Files panel.
 *
 * @param file - Path and optional line.
 * @param label - Chip text.
 * @param openFile - The conversation's file opener.
 * @returns The chip.
 */
export function fileChip(file: FileReference, label: ReactNode, openFile: OpenWorkspaceFile) {
  const glyph = fileGlyph(file.path.slice(file.path.lastIndexOf('/') + 1));
  const color =
    glyph.kind === 'dot'
      ? TONE_TEXT_CLASS[glyph.tone]
      : glyph.kind === 'markdown'
        ? 'text-blue'
        : undefined;
  return (
    <Chip
      variant="file"
      className="align-bottom"
      fileIconClassName={color}
      onClick={() => {
        openFile(file.path, file.line);
      }}
    >
      {label}
    </Chip>
  );
}

function plainCode(text: string) {
  const color = codeSpanColor(text);
  return (
    <Chip className="break-all whitespace-normal">
      {text}
      {color !== null && (
        <span
          aria-hidden="true"
          data-color-dot=""
          className="ml-1.5 inline-block size-2 rounded-full border border-line-strong align-baseline"
          style={{ backgroundColor: color }}
        />
      )}
    </Chip>
  );
}

function BareFile({
  file,
  text,
  links,
}: {
  file: FileReference;
  text: string;
  links: NonNullable<FileLinks>;
}) {
  const path = useLoadedFilePath(links.sessionId, file.path);
  return path === null ? plainCode(text) : fileChip({ ...file, path }, text, links.open);
}

/**
 * An inline code span: a file chip when it names a workspace file the
 * conversation can open, a colour with its dot, or a plain code chip. Never
 * a link to anything else: `@name` or `#12` in backticks stays code.
 *
 * @param text - The span's text.
 * @param links - The conversation's file opener, or null.
 * @returns The chip.
 */
export function inlineCode(text: string, links: FileLinks) {
  const file = parseFileReference(text);
  if (file === null || links === null) return plainCode(text);
  return file.path.includes('/') || text.startsWith('./') ? (
    fileChip(file, text, links.open)
  ) : (
    <BareFile file={file} text={text} links={links} />
  );
}
