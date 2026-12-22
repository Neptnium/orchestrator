import { MAX_ISSUE_REFERENCE_LOOKUPS, parsePullRequestLink } from '@app/protocol';
import { Fragment, lazy, type CSSProperties, type MouseEvent, type ReactNode } from 'react';
import { cx } from '../../../ui/cx';
import { Icon, type IconName } from '../../../ui/Icon';
import type { AppTheme } from '../../../ui/use-app-theme';
import { parseWorkspaceFileLink } from '../timeline/file-reference';
import { IssueLink, PullRequestLink, issueLinkOf } from '../timeline/PullRequestLink';
import { CodeBlock } from './CodeBlock';
import { Formula, MAX_FORMULA_LENGTH } from './Formula';
import {
  imageAttributes,
  MarkdownImage,
  pictureImage,
  shownInTheme,
  type ImageAttributes,
  type ImageResolver,
} from './images';
import { fileChip, inlineCode, LINK_CLASS, MarkdownLink, type FileLinks } from './links';
import { ALERT_KINDS, MARKERS, type AlertKind } from './parser';
import { safeMarkdownHref, type MarkdownProfile } from './policy';
import type { DocumentReferences, Reference } from './references';
import { RichBlock } from './RichBlock';
import { CONTENT_ID_PREFIX } from './sanitize';

const FormulaView = lazy(() => import('./math/katex'));
const GeoJsonView = lazy(() => import('./geo/GeoJsonView'));
const MermaidView = lazy(() => import('./mermaid/MermaidView'));
const StlView = lazy(() => import('./stl/StlView'));

/**
 * Type scale and spacing of a rendering: `chat` for messages, `document`
 * for a body read as a page (rules under the first two heading levels, as
 * on the git host), `compact` at panel size (review comments).
 */
export type MarkdownLayout = 'chat' | 'document' | 'compact';

/** Most formulas, and most diagrams, maps and models, one text draws; the rest stay source. */
export const MAX_FORMULAS = 500;
/** Most diagrams, maps and 3D models one text draws. */
export const MAX_RICH_BLOCKS = 24;
/**
 * Most distinct references of one text (or of one document, see
 * `ReferenceBudget`) whose chip is resolved when the text is shown; the
 * others keep their number and repository and are resolved when pointed at.
 * The size of one lookup request: a document resolves its chips in one.
 */
export const MAX_EAGER_REFERENCES = MAX_ISSUE_REFERENCE_LOOKUPS;
/** Longest Mermaid diagram drawn, in characters (the diagram frame checks it too). */
export const MAX_DIAGRAM_SOURCE = 20_000;
/** Longest GeoJSON and STL source drawn, in characters. */
export const MAX_GEOMETRY_SOURCE = 400_000;

/** What the walker needs to know while it turns nodes into elements. */
export interface RenderContext {
  /** Who wrote the text. */
  profile: MarkdownProfile;
  /** Type scale. */
  layout: MarkdownLayout;
  /** Prefix of every id of this rendering: two texts on a page never share one. */
  uid: string;
  /** The conversation's file opener, or null. */
  files: FileLinks;
  /** Where an image loads from; null in chat (an image is a link there). */
  images: ImageResolver | null;
  /** The document's references, found in running text; null in chat. */
  references: DocumentReferences | null;
  /** The application's theme, for themed images. */
  theme: AppTheme;
  /** Called when an image cannot be loaded. */
  onImageError?: (src: string) => void;
  /** Inside a link: no chip, no nested link. */
  inLink: boolean;
  /** Inside code or keyboard text: nothing is a reference. */
  literal: boolean;
  /**
   * Formulas and rich blocks drawn so far, and the issues and pull requests
   * whose chip reads the provider on sight (shared by the whole rendering).
   */
  budget: { formulas: number; rich: number; lookups: Set<string> };
}

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

/** Elements laid out as blocks: at the root, anything else joins a paragraph. */
const BLOCKS = new Set([
  'blockquote',
  'details',
  'div',
  'dl',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);

/** Parents whose blank text between children is layout noise, not content. */
const STRUCTURAL = new Set(['dl', 'ol', 'table', 'tbody', 'tfoot', 'thead', 'tr', 'ul']);

const HEADING_CLASS: Record<MarkdownLayout, Record<string, string>> = {
  chat: {
    h1: 'text-title',
    h2: 'text-[17px]/[24px]',
    h3: 'text-chat',
    h4: 'text-chat',
    h5: 'text-chat',
    h6: 'text-chat text-ink-3',
  },
  document: {
    h1: 'mt-3 border-b border-line-strong pb-2 text-[26px]/[32px] first:mt-0',
    h2: 'mt-3 border-b border-line-strong pb-1.5 text-[20px]/[28px] first:mt-0',
    h3: 'mt-2 text-[17px]/[24px] first:mt-0',
    h4: 'mt-1 text-chat first:mt-0',
    h5: 'text-secondary',
    h6: 'text-secondary text-ink-3',
  },
  compact: {
    h1: 'text-ui',
    h2: 'text-ui',
    h3: 'text-secondary',
    h4: 'text-secondary',
    h5: 'text-secondary',
    h6: 'text-secondary text-ink-3',
  },
};

const ALERT_LOOK: Record<AlertKind, { label: string; icon: IconName; text: string; rule: string }> =
  {
    note: { label: 'Note', icon: 'info', text: 'text-blue', rule: 'border-blue' },
    tip: { label: 'Tip', icon: 'lightbulb', text: 'text-green', rule: 'border-green' },
    important: {
      label: 'Important',
      icon: 'message-alert',
      text: 'text-violet',
      rule: 'border-violet',
    },
    warning: {
      label: 'Warning',
      icon: 'triangle-alert',
      text: 'text-orange',
      rule: 'border-orange',
    },
    caution: { label: 'Caution', icon: 'octagon-alert', text: 'text-red', rule: 'border-red' },
  };

const ALIGNMENTS = new Set(['left', 'center', 'right', 'justify']);

function alignStyle(element: Element): CSSProperties | undefined {
  const align = element.getAttribute('align')?.toLowerCase();
  return align !== undefined && ALIGNMENTS.has(align)
    ? { textAlign: align as CSSProperties['textAlign'] }
    : undefined;
}

function hasClass(element: Element, name: string): boolean {
  return (element.getAttribute('class') ?? '').split(/\s+/).includes(name);
}

// Language a `<code>` or `<pre>` names: `class="language-x"` or `lang="x"`.
function languageOf(element: Element | null): string | null {
  if (element === null) return null;
  for (const name of (element.getAttribute('class') ?? '').split(/\s+/)) {
    if (name.startsWith('language-')) return name.slice('language-'.length);
  }
  return element.getAttribute('lang');
}

function spanOf(value: string | null): number | undefined {
  const count = Number(value);
  return value !== null && Number.isInteger(count) && count >= 1 && count <= 1000
    ? count
    : undefined;
}

// The id an element gets on the page: the one its text wrote, behind the
// sanitiser's `user-content-` prefix and this rendering's own.
function contentId(element: Element, context: RenderContext): string | undefined {
  const written =
    element.getAttribute('id') ?? (element.localName === 'a' ? element.getAttribute('name') : null);
  if (written === null || written === '') return undefined;
  return (
    context.uid + (written.startsWith(CONTENT_ID_PREFIX) ? written : CONTENT_ID_PREFIX + written)
  );
}

// Attributes any element may carry over: its id, tooltip, direction and language.
function common(element: Element, context: RenderContext) {
  const id = contentId(element, context);
  const dir = element.getAttribute('dir')?.toLowerCase();
  return {
    id,
    // An anchor target takes focus when a link of the text jumps to it.
    tabIndex: id === undefined ? undefined : -1,
    title: element.getAttribute('title') ?? undefined,
    lang: element.getAttribute('lang') ?? undefined,
    dir: dir === 'ltr' || dir === 'rtl' || dir === 'auto' ? dir : undefined,
  } as const;
}

// Jumps to an anchor of the same rendering, without touching the page's address.
function jumpTo(event: MouseEvent<HTMLAnchorElement>, id: string): void {
  event.preventDefault();
  const root = event.currentTarget.closest('[data-markdown]');
  for (const candidate of root?.querySelectorAll<HTMLElement>('[id]') ?? []) {
    if (candidate.id !== id) continue;
    if (typeof candidate.scrollIntoView === 'function')
      candidate.scrollIntoView({ block: 'start' });
    candidate.focus({ preventScroll: true });
    return;
  }
}

function renderLink(
  href: string,
  title: string | undefined,
  body: () => ReactNode,
  context: RenderContext,
  plain: boolean,
  className?: string,
  label?: string,
): ReactNode {
  if (href.startsWith('#')) {
    let fragment = href.slice(1);
    try {
      fragment = decodeURIComponent(fragment);
    } catch {
      // Kept as written.
    }
    if (fragment === '') return body();
    const id =
      context.uid +
      (fragment.startsWith(CONTENT_ID_PREFIX) ? fragment : CONTENT_ID_PREFIX + fragment);
    return (
      <a
        href={`#${id}`}
        title={title}
        aria-label={label}
        className={className ?? LINK_CLASS}
        onClick={(event) => {
          jumpTo(event, id);
        }}
      >
        {body()}
      </a>
    );
  }
  if (safeMarkdownHref(href) === null) {
    const file = context.files === null ? null : parseWorkspaceFileLink(href);
    return file === null || context.files === null
      ? body()
      : fileChip(file, body(), context.files.open);
  }
  // A chip's title and state cost reads of the provider: on sight for the
  // first distinct ones of a text, on the reader's interest for the others.
  const eager = (page: string): boolean => {
    const { lookups } = context.budget;
    if (lookups.has(page)) return true;
    if (lookups.size >= MAX_EAGER_REFERENCES) return false;
    lookups.add(page);
    return true;
  };
  if (!plain) {
    const pull = parsePullRequestLink(href);
    if (pull !== null) return <PullRequestLink href={href} link={pull} eager={eager(pull.url)} />;
  }
  const anchor = (
    <MarkdownLink href={href} title={title}>
      {body()}
    </MarkdownLink>
  );
  const issue = plain ? null : issueLinkOf(href);
  return issue === null ? (
    anchor
  ) : (
    <IssueLink href={href} link={issue} eager={eager(href)}>
      {anchor}
    </IssueLink>
  );
}

function renderReference(reference: Reference, context: RenderContext): ReactNode {
  if (reference.kind === 'commit') {
    return (
      <MarkdownLink href={reference.url}>
        <span className="mono text-[0.93em]">{reference.label ?? reference.text.slice(0, 7)}</span>
      </MarkdownLink>
    );
  }
  if (reference.kind === 'mention') {
    return (
      <MarkdownLink href={reference.url}>
        <span className="font-medium">{reference.text}</span>
      </MarkdownLink>
    );
  }
  return renderLink(reference.url, undefined, () => reference.text, context, false);
}

function renderText(text: string, context: RenderContext): ReactNode {
  if (context.references === null || context.inLink || context.literal) return text;
  const parts = context.references.find(text);
  if (parts === null) return text;
  return parts.map((part, index) =>
    typeof part === 'string' ? (
      part
    ) : (
      <Fragment key={index}>{renderReference(part, context)}</Fragment>
    ),
  );
}

function renderNode(node: Node, context: RenderContext): ReactNode {
  if (node.nodeType === 3) return renderText(node.nodeValue ?? '', context);
  return node.nodeType === 1 ? renderElement(node as Element, context) : null;
}

// Children in an inline context: every node, in order.
function renderChildren(parent: Node, context: RenderContext): ReactNode[] {
  const structural = parent.nodeType === 1 && STRUCTURAL.has((parent as Element).localName);
  const children: ReactNode[] = [];
  parent.childNodes.forEach((node, index) => {
    if (structural && node.nodeType === 3 && (node.nodeValue ?? '').trim() === '') return;
    children.push(<Fragment key={index}>{renderNode(node, context)}</Fragment>);
  });
  return children;
}

function isBlock(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const element = node as Element;
  return BLOCKS.has(element.localName) || hasClass(element, MARKERS.mathBlock);
}

/**
 * Children in a block context (the root, a quote, a `<details>`): blocks as
 * they are, and each run of text and inline elements between them as a
 * paragraph.
 *
 * @param nodes - The nodes.
 * @param context - The rendering context.
 * @param lead - Inline content put at the start of the first paragraph.
 * @returns The blocks.
 */
export function renderBlocks(
  nodes: Iterable<Node>,
  context: RenderContext,
  lead?: ReactNode,
): ReactNode[] {
  const blocks: ReactNode[] = [];
  let run: Node[] = [];
  let key = 0;
  let pending = lead;
  const flush = (): void => {
    const visible = run.some((node) => node.nodeType === 1 || (node.nodeValue ?? '').trim() !== '');
    if (visible) {
      const start = key;
      blocks.push(
        <p key={`run-${String(start)}`} className="m-0 [overflow-wrap:anywhere]">
          {pending !== undefined && <>{pending} </>}
          {run.map((node, index) => (
            <Fragment key={index}>{renderNode(node, context)}</Fragment>
          ))}
        </p>,
      );
      pending = undefined;
    }
    run = [];
  };
  for (const node of nodes) {
    if (isBlock(node)) {
      flush();
      const element = node as Element;
      const first = pending !== undefined && element.localName === 'p';
      blocks.push(
        <Fragment key={key}>
          {renderElement(element, context, first ? pending : undefined)}
        </Fragment>,
      );
      if (first) pending = undefined;
    } else {
      run.push(node);
    }
    key += 1;
  }
  flush();
  return blocks;
}

function renderCode(text: string, info: string, context: RenderContext): ReactNode {
  const kind = info.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  const rich = (): boolean => {
    context.budget.rich += 1;
    return context.budget.rich <= MAX_RICH_BLOCKS;
  };
  if (kind === 'math' && rich()) {
    return (
      <RichBlock
        what="formula"
        source={text.trim()}
        info="latex"
        maxLength={MAX_FORMULA_LENGTH}
        View={FormulaView}
      />
    );
  }
  // In every profile: the diagram is drawn in a frame without origin or network.
  if (kind === 'mermaid' && rich()) {
    return (
      <RichBlock
        what="diagram"
        source={text}
        info="mermaid"
        maxLength={MAX_DIAGRAM_SOURCE}
        View={MermaidView}
      />
    );
  }
  // A map asks a tile host for the place its geometry covers, and a model
  // takes a WebGL context: for what was written on the provider only.
  if (context.profile === 'document' && kind === 'geojson' && rich()) {
    return (
      <RichBlock
        what="map"
        source={text}
        info="json"
        maxLength={MAX_GEOMETRY_SOURCE}
        View={GeoJsonView}
      />
    );
  }
  if (context.profile === 'document' && kind === 'stl' && rich()) {
    return (
      <RichBlock
        what="3D model"
        source={text}
        info=""
        maxLength={MAX_GEOMETRY_SOURCE}
        View={StlView}
      />
    );
  }
  return <CodeBlock text={text} info={info} compact={context.layout === 'compact'} />;
}

function renderImage(attributes: ImageAttributes, context: RenderContext): ReactNode {
  const label = attributes.alt === '' ? 'Image' : attributes.alt;
  if (attributes.source === null) return label;
  if (!shownInTheme(attributes.source, context.theme)) return null;
  const src = context.images?.(attributes.source) ?? null;
  if (src === null) {
    return context.inLink ? label : <MarkdownLink href={attributes.source}>{label}</MarkdownLink>;
  }
  return (
    <MarkdownImage
      src={src}
      attributes={attributes}
      linked={context.inLink}
      onError={context.onImageError}
    />
  );
}

function renderAlert(element: Element, kind: AlertKind, context: RenderContext): ReactNode {
  const look = ALERT_LOOK[kind];
  return (
    <div
      role="note"
      aria-label={look.label}
      className={cx('flex min-w-0 flex-col gap-2 border-l-[3px] py-1 pl-3.5', look.rule)}
    >
      <p className={cx('m-0 flex items-center gap-2 font-medium', look.text)}>
        <Icon name={look.icon} size={16} />
        {look.label}
      </p>
      {renderBlocks(element.childNodes, context)}
    </div>
  );
}

function renderDetails(element: Element, context: RenderContext): ReactNode {
  const summary = Array.from(element.children).find((child) => child.localName === 'summary');
  const rest = Array.from(element.childNodes).filter((node) => node !== summary);
  return (
    <details open={element.hasAttribute('open')} className="min-w-0" {...common(element, context)}>
      <summary className="cursor-pointer [overflow-wrap:anywhere] marker:text-ink-3">
        {summary === undefined ? 'Details' : renderChildren(summary, context)}
      </summary>
      <div className="mt-2 flex min-w-0 flex-col gap-3">{renderBlocks(rest, context)}</div>
    </details>
  );
}

// Turns one sanitised element into a React element, from this table only:
// an element it does not name gives its children and nothing else, and no
// attribute reaches the page unless a case below reads it.
function renderElement(element: Element, context: RenderContext, lead?: ReactNode): ReactNode {
  if (element.namespaceURI !== HTML_NAMESPACE) return renderChildren(element, context);
  const name = element.localName;
  const shared = common(element, context);
  const body = (): ReactNode[] => renderChildren(element, context);
  switch (name) {
    case 'p':
      return (
        <p {...shared} className="m-0 [overflow-wrap:anywhere]" style={alignStyle(element)}>
          {lead !== undefined && <>{lead} </>}
          {body()}
        </p>
      );
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const Heading = name;
      return (
        <Heading
          {...shared}
          className={cx(
            'm-0 font-semibold [overflow-wrap:anywhere]',
            HEADING_CLASS[context.layout][name],
          )}
          style={alignStyle(element)}
        >
          {body()}
        </Heading>
      );
    }
    case 'em':
    case 'i':
      return <em {...shared}>{body()}</em>;
    case 'strong':
    case 'b':
      return <strong {...shared}>{body()}</strong>;
    case 'del':
    case 's':
    case 'strike':
      return <del {...shared}>{body()}</del>;
    case 'ins':
      return (
        <ins {...shared} className="underline underline-offset-2">
          {body()}
        </ins>
      );
    case 'sub':
      return <sub {...shared}>{body()}</sub>;
    case 'sup':
      return <sup {...shared}>{body()}</sup>;
    case 'mark':
      return (
        <mark {...shared} className="rounded-xs bg-orange/25 px-0.5 text-ink">
          {body()}
        </mark>
      );
    case 'kbd':
      return (
        <kbd
          {...shared}
          className="mono inline-block rounded-xs border border-b-2 border-line-strong bg-surface px-1.5 align-baseline text-[0.86em]/[1.5] text-ink"
        >
          {renderChildren(element, { ...context, literal: true })}
        </kbd>
      );
    case 'samp':
    case 'tt':
    case 'var':
      return (
        <span {...shared} className="mono text-[0.93em]">
          {renderChildren(element, { ...context, literal: true })}
        </span>
      );
    case 'small':
      return <small {...shared}>{body()}</small>;
    case 'abbr':
      return <abbr {...shared}>{body()}</abbr>;
    case 'cite':
    case 'dfn':
      return <em {...shared}>{body()}</em>;
    case 'q':
      return <q {...shared}>{body()}</q>;
    case 'bdo':
      return <bdo {...shared}>{body()}</bdo>;
    case 'ruby':
      return <ruby {...shared}>{body()}</ruby>;
    case 'rt':
      return <rt>{body()}</rt>;
    case 'rp':
      return <rp>{body()}</rp>;
    case 'br':
      return <br />;
    case 'wbr':
      return <wbr />;
    case 'hr':
      return (
        <hr
          className={cx(
            'm-0 border-line-strong',
            context.layout === 'document' && 'h-[3px] rounded-full border-0 bg-line-strong',
          )}
        />
      );
    case 'span': {
      if (hasClass(element, MARKERS.task)) {
        const checked = hasClass(element, `${MARKERS.task}-checked`);
        return (
          <input
            type="checkbox"
            checked={checked}
            disabled
            readOnly
            aria-label={checked ? 'Completed task' : 'Incomplete task'}
            // In the gutter where the bullet would be.
            className="mr-1.5 -ml-[19px] align-middle"
          />
        );
      }
      if (hasClass(element, MARKERS.math)) {
        const tex = element.textContent;
        context.budget.formulas += 1;
        return context.budget.formulas > MAX_FORMULAS ? (
          `$${tex}$`
        ) : (
          <Formula tex={tex} display={hasClass(element, MARKERS.mathDisplay)} />
        );
      }
      return <span {...shared}>{body()}</span>;
    }
    case 'blockquote': {
      const kind = ALERT_KINDS.find((candidate) =>
        hasClass(element, `${MARKERS.alert}-${candidate}`),
      );
      if (kind !== undefined) return renderAlert(element, kind, context);
      return (
        <blockquote
          {...shared}
          className="m-0 flex min-w-0 flex-col gap-2 border-l-2 border-line-strong pl-3 text-ink-2"
        >
          {renderBlocks(element.childNodes, context)}
        </blockquote>
      );
    }
    case 'ul':
      return (
        <ul {...shared} className="m-0 list-disc space-y-1 pl-5">
          {body()}
        </ul>
      );
    case 'ol':
      return (
        <ol
          {...shared}
          start={Number(element.getAttribute('start') ?? 1) || 1}
          reversed={element.hasAttribute('reversed')}
          className="m-0 list-decimal space-y-1 pl-5"
        >
          {body()}
        </ol>
      );
    case 'li':
      return (
        <li
          {...shared}
          className={cx(
            'space-y-1 [overflow-wrap:anywhere]',
            hasClass(element, MARKERS.taskItem) && 'list-none',
          )}
        >
          {body()}
        </li>
      );
    case 'dl':
      return (
        <dl {...shared} className="m-0 flex flex-col gap-1">
          {body()}
        </dl>
      );
    case 'dt':
      return (
        <dt {...shared} className="font-semibold">
          {body()}
        </dt>
      );
    case 'dd':
      return (
        <dd {...shared} className="m-0 pl-4">
          {body()}
        </dd>
      );
    case 'a': {
      const href = element.getAttribute('href');
      const inside: RenderContext = { ...context, files: null, inLink: true };
      if (href === null || context.inLink) {
        // A bare anchor target, or a link written inside a link.
        return <span {...shared}>{renderChildren(element, inside)}</span>;
      }
      const backref = hasClass(element, MARKERS.footnoteBackref);
      const link = renderLink(
        // An address of an issue that is a pull request opens the pull request.
        context.references?.page(href) ?? href,
        shared.title,
        () => renderChildren(element, inside),
        context,
        element.querySelector('img, picture') !== null,
        backref ? 'text-code-ink no-underline' : undefined,
        backref ? 'Back to the reference' : undefined,
      );
      return shared.id === undefined ? (
        link
      ) : (
        <span id={shared.id} tabIndex={-1}>
          {link}
        </span>
      );
    }
    case 'code':
      return inlineCode(element.textContent, context.inLink ? null : context.files);
    case 'pre': {
      const code = element.children.length === 1 ? element.firstElementChild : null;
      const inner = code?.localName === 'code' ? code : null;
      return renderCode(
        (inner ?? element).textContent,
        languageOf(inner) ?? languageOf(element) ?? '',
        context,
      );
    }
    case 'table':
      return (
        <div className="max-w-full overflow-x-auto">
          <table {...shared} className="min-w-max border-collapse text-ui">
            {body()}
          </table>
        </div>
      );
    case 'caption':
      return <caption className="pb-1.5 text-secondary text-ink-3">{body()}</caption>;
    case 'thead':
      return <thead className="bg-surface-2">{body()}</thead>;
    case 'tbody':
      return <tbody>{body()}</tbody>;
    case 'tfoot':
      return <tfoot>{body()}</tfoot>;
    case 'tr':
      return <tr>{body()}</tr>;
    case 'td':
    case 'th': {
      const Cell = name;
      return (
        <Cell
          {...shared}
          colSpan={spanOf(element.getAttribute('colspan'))}
          rowSpan={spanOf(element.getAttribute('rowspan'))}
          className={cx(
            'border border-line-strong px-2.5 py-1.5',
            name === 'th' && 'font-semibold',
            // A cell that spans rows is centred on them, as on the git host.
            element.hasAttribute('rowspan') ? 'align-middle' : 'align-top',
          )}
          style={alignStyle(element) ?? { textAlign: 'left' }}
        >
          {body()}
        </Cell>
      );
    }
    case 'details':
      return renderDetails(element, context);
    case 'summary':
      return body();
    case 'img':
      return renderImage(imageAttributes(element), context);
    case 'picture': {
      const image = pictureImage(element, context.theme);
      return image === null ? null : renderImage(image, context);
    }
    case 'source':
      return null;
    case 'section':
      if (hasClass(element, MARKERS.footnotes)) {
        return (
          <section
            aria-label="Footnotes"
            className="mt-1 border-t border-line-strong pt-3 text-secondary text-ink-2 [&_ol]:space-y-1"
          >
            {renderBlocks(element.childNodes, context)}
          </section>
        );
      }
      return (
        <div {...shared} className="flex min-w-0 flex-col gap-3" style={alignStyle(element)}>
          {renderBlocks(element.childNodes, context)}
        </div>
      );
    case 'div':
      if (hasClass(element, MARKERS.mathBlock)) {
        context.budget.rich += 1;
        const tex = element.textContent;
        return context.budget.rich > MAX_RICH_BLOCKS ? (
          <CodeBlock text={tex} info="latex" />
        ) : (
          <RichBlock
            what="formula"
            source={tex}
            info="latex"
            maxLength={MAX_FORMULA_LENGTH}
            View={FormulaView}
          />
        );
      }
      return (
        <div {...shared} className="flex min-w-0 flex-col gap-3" style={alignStyle(element)}>
          {renderBlocks(element.childNodes, context)}
        </div>
      );
    case 'figure':
      return (
        <figure {...shared} className="m-0 flex min-w-0 flex-col gap-2">
          {renderBlocks(element.childNodes, context)}
        </figure>
      );
    case 'figcaption':
      return <figcaption className="text-secondary text-ink-3">{body()}</figcaption>;
    default:
      return body();
  }
}
