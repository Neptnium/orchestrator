import type { RenderedMarkdown } from '@app/protocol';
import {
  createContext,
  useContext,
  useId,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { cx } from '../../../ui/cx';
import { useAppTheme } from '../../../ui/use-app-theme';
import { ChatFileLinks } from '../timeline/file-links';
import { imageResolver } from './images';
import { markdownParserVersion, renderMarkdownHtml, subscribeMarkdownParser } from './parser';
import type { MarkdownProfile } from './policy';
import { documentReferences, type DocumentRepository } from './references';
import { renderBlocks, type MarkdownLayout, type RenderContext } from './render';
import { sanitizeMarkdownHtml } from './sanitize';

/**
 * The references already resolved on sight in a document made of several
 * texts (an issue's body and its comments): they share one bound
 * (`MAX_EAGER_REFERENCES`), so the document as a whole asks for a bounded
 * number of issues and pull requests. Without it each text has its own.
 */
export const ReferenceBudget = createContext<Set<string> | null>(null);

/** Props of {@link Markdown}. */
export interface MarkdownProps {
  /** Markdown text, possibly still streaming. */
  text: string;
  /**
   * Who wrote it, which decides what may load: `chat` (the default) for
   * anything an agent or a user of the application wrote, `document` for a
   * body or comment written on the git host or the issue tracker.
   */
  profile?: MarkdownProfile;
  /** Type scale: `chat` by default. */
  layout?: MarkdownLayout;
  /**
   * Whether a line break inside a paragraph is kept (the default: a message,
   * a comment) or joined (a Markdown file).
   */
  breaks?: boolean;
  /** Inline content before the first paragraph, or on its own before other blocks. */
  lead?: ReactNode;
  /** `document` only: the repository its references are resolved against. */
  repository?: DocumentRepository | null;
  /** `document` only: what the provider's own rendering resolved in the text. */
  rendered?: RenderedMarkdown;
  /** `document` only: an image could not be loaded (a signed address that expired). */
  onImageError?: (src: string) => void;
  /** Extra classes of the root. */
  className?: string;
}

const ROOT_CLASS: Record<MarkdownLayout, string> = {
  chat: 'gap-3 text-chat',
  document: 'gap-4 text-chat',
  compact: 'gap-2 text-secondary',
};

/**
 * Renders GitHub-flavoured Markdown: the one renderer of messages, file
 * previews, instructions, review comments and provider documents.
 *
 * @remarks
 * Three steps, none of which puts HTML text into the page:
 * `renderMarkdownHtml` (markdown-it, raw HTML of the accepted elements
 * passing through), `sanitizeMarkdownHtml` (DOMPurify: an inert tree with
 * only the profile's elements and the safe attributes), and `renderBlocks`,
 * which builds React elements from that tree with its own table of
 * elements. See `README.md` in this folder for what each profile may do.
 *
 * @param props - The text and how to read it.
 * @returns The rendered blocks.
 */
export function Markdown({
  text,
  profile = 'chat',
  layout = 'chat',
  breaks = true,
  lead,
  repository = null,
  rendered,
  onImageError,
  className,
}: MarkdownProps) {
  const files = useContext(ChatFileLinks);
  const sharedLookups = useContext(ReferenceBudget);
  const theme = useAppTheme();
  const uid = useId();
  // The emoji table arrives after the first text that needs it.
  const version = useSyncExternalStore(subscribeMarkdownParser, markdownParserVersion, () => 0);
  const fragment = useMemo(
    () => sanitizeMarkdownHtml(renderMarkdownHtml(text, profile, breaks), profile),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` names the parser in use.
    [text, profile, breaks, version],
  );
  const images = useMemo(
    () => (profile === 'document' ? imageResolver(rendered) : null),
    [profile, rendered],
  );
  const references = useMemo(
    () => (profile === 'document' ? documentReferences(repository, rendered) : null),
    [profile, repository, rendered],
  );
  const first = Array.from(fragment.childNodes).find(
    (node) => node.nodeType === 1 || (node.nodeValue ?? '').trim() !== '',
  );
  // The lead joins a first paragraph (or first run of text); it stands alone
  // before a first block of another kind.
  const leadAlone =
    lead !== undefined &&
    (first === undefined || (first.nodeType === 1 && (first as Element).localName !== 'p'));
  const blocks = useMemo(() => {
    const context: RenderContext = {
      profile,
      layout,
      uid,
      files,
      images,
      references,
      theme,
      onImageError,
      inLink: false,
      literal: false,
      budget: { formulas: 0, rich: 0, lookups: sharedLookups ?? new Set() },
    };
    return renderBlocks(fragment.childNodes, context, leadAlone ? undefined : lead);
  }, [
    fragment,
    profile,
    layout,
    uid,
    files,
    images,
    references,
    theme,
    onImageError,
    lead,
    leadAlone,
    sharedLookups,
  ]);
  return (
    <div
      data-markdown={profile}
      className={cx('flex max-w-full min-w-0 flex-col text-ink', ROOT_CLASS[layout], className)}
    >
      {leadAlone && <p className="m-0">{lead}</p>}
      {blocks}
    </div>
  );
}
