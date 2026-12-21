import { parsePullRequestLink } from '@app/protocol';
import { Fragment, useContext, useMemo, type ContextType, type ReactNode } from 'react';
import { Chip } from '../../../ui/Chip';
import { cx } from '../../../ui/cx';
import { TONE_TEXT_CLASS } from '../../../ui/tone';
import { HighlightedCode } from '../code/HighlightedCode';
import { codeLanguage } from '../code/languages';
import { fileGlyph } from '../panels/files/file-kinds';
import type { OpenWorkspaceFile } from '../panels/files/use-open-in-files';
import { parseChatMarkdown, safeMarkdownHref, type MarkdownNode } from './chat-markdown';
import { ChatFileLinks, useLoadedFilePath } from './file-links';
import { parseFileReference, parseWorkspaceFileLink, type FileReference } from './file-reference';
import { IssueLink, PullRequestLink, issueLinkOf } from './PullRequestLink';

type FileLinks = ContextType<typeof ChatFileLinks>;

/** Props of {@link AgentText}. */
export interface AgentTextProps {
  /** Markdown message, possibly still streaming. */
  text: string;
  /** Inline content before the first paragraph, or on its own before other blocks. */
  lead?: ReactNode;
}

function MarkdownLink({ href, children }: { href: string; children: ReactNode }) {
  const safe = safeMarkdownHref(href);
  return safe === null ? (
    children
  ) : (
    <a
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      className="text-code-ink underline underline-offset-2 [overflow-wrap:anywhere]"
    >
      {children}
    </a>
  );
}

function fileChip(file: FileReference, label: ReactNode, openFile: OpenWorkspaceFile) {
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
  return <Chip className="break-all whitespace-normal">{text}</Chip>;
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

function inlineCode(text: string, links: FileLinks) {
  const file = parseFileReference(text);
  if (file === null || links === null) return plainCode(text);
  return file.path.includes('/') || text.startsWith('./') ? (
    fileChip(file, text, links.open)
  ) : (
    <BareFile file={file} text={text} links={links} />
  );
}

function renderNodes(nodes: MarkdownNode[], links: FileLinks, lead?: ReactNode): ReactNode {
  return nodes.map((node, index) => (
    <Fragment key={index}>{renderNode(node, links, index === 0 ? lead : undefined)}</Fragment>
  ));
}

function renderNode(
  { token, children }: MarkdownNode,
  links: FileLinks,
  lead?: ReactNode,
): ReactNode {
  const body = () => renderNodes(children, token.type === 'link_open' ? null : links);
  switch (token.type) {
    case 'inline':
      return body();
    case 'paragraph_open':
      return token.hidden ? (
        body()
      ) : (
        <p className="m-0 [overflow-wrap:anywhere]">
          {lead !== undefined && <>{lead} </>}
          {body()}
        </p>
      );
    case 'heading_open': {
      const Heading = token.tag as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      return (
        <Heading
          className={cx(
            'm-0 font-semibold [overflow-wrap:anywhere]',
            token.tag === 'h1' ? 'text-title' : token.tag === 'h2' ? 'text-[17px]' : 'text-chat',
          )}
        >
          {body()}
        </Heading>
      );
    }
    case 'em_open':
      return <em>{body()}</em>;
    case 'strong_open':
      return <strong>{body()}</strong>;
    case 's_open':
      return <del>{body()}</del>;
    case 'text':
    case 'html_inline':
    case 'html_block':
      return token.content;
    case 'softbreak':
    case 'hardbreak':
      return <br />;
    case 'hr':
      return <hr className="m-0 border-line-strong" />;
    case 'blockquote_open':
      return (
        <blockquote className="m-0 flex min-w-0 flex-col gap-2 border-l-2 border-line-strong pl-3 text-ink-2">
          {body()}
        </blockquote>
      );
    case 'bullet_list_open':
      return <ul className="m-0 list-disc space-y-1 pl-5">{body()}</ul>;
    case 'ordered_list_open':
      return (
        <ol start={Number(token.attrGet('start') ?? 1)} className="m-0 list-decimal space-y-1 pl-5">
          {body()}
        </ol>
      );
    case 'list_item_open':
      return (
        <li
          className={cx(
            'space-y-1 [overflow-wrap:anywhere]',
            token.attrGet('class') === 'task-list-item' && 'list-none',
          )}
        >
          {body()}
        </li>
      );
    case 'task_marker': {
      const checked = token.content === 'checked';
      return (
        <input
          type="checkbox"
          checked={checked}
          disabled
          aria-label={checked ? 'Completed task' : 'Incomplete task'}
          className="mr-1.5 align-middle"
        />
      );
    }
    case 'link_open': {
      const href = token.attrGet('href') ?? '';
      if (safeMarkdownHref(href) === null) {
        const file = links === null ? null : parseWorkspaceFileLink(href);
        return file === null || links === null ? body() : fileChip(file, body(), links.open);
      }
      const pull = parsePullRequestLink(href);
      if (pull !== null) return <PullRequestLink href={href} link={pull} />;
      const issue = issueLinkOf(href);
      const anchor = <MarkdownLink href={href}>{body()}</MarkdownLink>;
      return issue === null ? (
        anchor
      ) : (
        <IssueLink href={href} link={issue}>
          {anchor}
        </IssueLink>
      );
    }
    case 'image': {
      const alt = children.map(({ token: part }) => part.content).join('');
      return <MarkdownLink href={token.attrGet('src') ?? ''}>{alt || 'Image'}</MarkdownLink>;
    }
    case 'code_inline':
      return inlineCode(token.content, links);
    case 'code_block':
    case 'fence': {
      const language = codeLanguage(token.info);
      return (
        <pre
          aria-label={language === null ? 'Code' : `Code, ${language}`}
          className="mono m-0 max-w-full overflow-x-auto rounded-card border border-line bg-surface px-4 py-3 text-code whitespace-pre text-ink"
        >
          <HighlightedCode text={token.content} language={language} />
        </pre>
      );
    }
    case 'table_open':
      return (
        <div className="max-w-full overflow-x-auto">
          <table className="min-w-max border-collapse text-ui">{body()}</table>
        </div>
      );
    case 'thead_open':
      return <thead className="bg-surface-2">{body()}</thead>;
    case 'tbody_open':
      return <tbody>{body()}</tbody>;
    case 'tr_open':
      return <tr>{body()}</tr>;
    case 'td_open':
    case 'th_open': {
      const Cell = token.type === 'th_open' ? 'th' : 'td';
      const align = token.attrGet('style');
      const textAlign =
        align === 'text-align:right' ? 'right' : align === 'text-align:center' ? 'center' : 'left';
      return (
        <Cell className="border border-line-strong px-2.5 py-1.5" style={{ textAlign }}>
          {body()}
        </Cell>
      );
    }
    default:
      return body();
  }
}

/**
 * Renders Markdown chat content without injecting HTML. The current conversation
 * can supply a file opener for path-like inline code.
 * @param props - The message and what leads its first paragraph.
 * @returns The rendered chat blocks.
 */
export function AgentText({ text, lead }: AgentTextProps) {
  const links = useContext(ChatFileLinks);
  const nodes = useMemo(() => parseChatMarkdown(text), [text]);
  const leadInParagraph = nodes[0]?.token.type === 'paragraph_open';
  return (
    <div className="flex min-w-0 max-w-full flex-col gap-3 text-chat text-ink">
      {lead !== undefined && !leadInParagraph && <p className="m-0">{lead}</p>}
      {renderNodes(nodes, links, leadInParagraph ? lead : undefined)}
    </div>
  );
}
