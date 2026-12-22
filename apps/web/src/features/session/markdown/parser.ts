import MarkdownIt from 'markdown-it';
import footnotes from 'markdown-it-footnote';
import { allowedElements, type MarkdownProfile } from './policy';
import { createSlugger } from './slug';

type Parser = InstanceType<typeof MarkdownIt>;
type MarkdownToken = ReturnType<Parser['parse']>[number];

/** What the rules read from the environment of one rendering. */
interface RenderEnvironment {
  profile: MarkdownProfile;
  /** False joins the lines of a paragraph, as in a Markdown file. */
  breaks: boolean;
}

/**
 * Classes the parser puts on what it generates, for the renderer to find.
 * The sanitiser lets `class` through and the renderer never copies it to the
 * page. A text can write these classes itself as raw HTML: each one only
 * selects a rendering its Markdown syntax selects too, so forging one gains
 * nothing.
 */
export const MARKERS = {
  /** `<span>` in front of a task list item; `-checked` or `-unchecked` follows. */
  task: 'md-task',
  /** `<li>` of a task list item. */
  taskItem: 'md-task-item',
  /** `<blockquote>` of an alert; `-note`, `-tip`... follows. */
  alert: 'md-alert',
  /** `<span>` of an inline formula; its text is the TeX source. */
  math: 'md-math',
  /** Added to an inline `$$...$$`: display style. */
  mathDisplay: 'md-math-display',
  /** `<div>` of a block formula. */
  mathBlock: 'md-math-block',
  /** `<sup>` of a footnote reference. */
  footnoteRef: 'md-footnote-ref',
  /** `<section>` of the footnotes. */
  footnotes: 'md-footnotes',
  /** Link from a footnote back to its reference. */
  footnoteBackref: 'md-footnote-backref',
} as const;

/** The five alerts of GitHub. */
export const ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const;

/** Kind of an alert. */
export type AlertKind = (typeof ALERT_KINDS)[number];

/** Text an automatic link may start with: a scheme, or the `www.` host prefix. */
const LINKABLE_TEXT = /^(?:[a-z][a-z0-9+.-]*:|www\.)/i;

/** First line of an alert's quote. */
const ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)/i;

/** An emoji code: `:name:`. */
const EMOJI_CODE = /:([a-z0-9_+-]{1,40}):/gi;

/** Longest inline formula looked for, and most lines of a block one. */
const MAX_INLINE_MATH = 2000;
const MAX_MATH_BLOCK_LINES = 200;

const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** The `<` that open no accepted element, end tag or comment, per profile. */
const REFUSED_TAG: Record<MarkdownProfile, RegExp> = {
  chat: refusedTag('chat'),
  document: refusedTag('document'),
};

function refusedTag(profile: MarkdownProfile): RegExp {
  const names = allowedElements(profile).join('|');
  return new RegExp(`<(?!/?(?:${names})(?=[\\s/>])|!--)`, 'gi');
}

function createParser(emoji: Readonly<Record<string, string>> | null): Parser {
  const parser = new MarkdownIt({ html: true, linkify: true });
  const { escapeHtml } = parser.utils;

  // A line break inside a paragraph is kept in a message and in a comment
  // (as on GitHub, and as chat always did), and joined in a Markdown file.
  parser.renderer.rules.softbreak = (_tokens, _index, _options, env: RenderEnvironment) =>
    env.breaks ? '<br>\n' : '\n';

  parser.use(footnotes);
  // `^[inline note]` is not GitHub's.
  parser.inline.ruler.disable('footnote_inline');

  // Fuzzy linkify also links bare names whose extension is a top-level domain
  // (`README.md`, `setup.py`, `main.rs`): chat is full of file names, so an
  // automatic link stays one only when its text has a scheme, starts with
  // `www.`, or is an email address. The other matches go back to text.
  parser.core.ruler.after('linkify', 'bare_name_links', (state) => {
    for (const token of state.tokens) {
      const children = token.children;
      if (token.type !== 'inline' || children === null) continue;
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const open = children[index];
        if (open?.type !== 'link_open' || open.markup !== 'linkify') continue;
        const text = children[index + 1]?.content ?? '';
        if (LINKABLE_TEXT.test(text) || open.attrGet('href')?.startsWith('mailto:')) continue;
        // [link_open, text, link_close]: keep the text alone.
        children.splice(index + 2, 1);
        children.splice(index, 1);
      }
    }
  });

  // Alerts: a top-level quote whose first line is `[!NOTE]` and its like.
  parser.core.ruler.after('block', 'alerts', (state) => {
    const tokens = state.tokens;
    for (let index = 0; index < tokens.length - 2; index += 1) {
      const quote = tokens[index];
      const inline = tokens[index + 2];
      if (
        quote?.type !== 'blockquote_open' ||
        quote.level !== 0 ||
        tokens[index + 1]?.type !== 'paragraph_open' ||
        inline?.type !== 'inline'
      )
        continue;
      const match = ALERT_MARKER.exec(inline.content);
      if (match?.[1] === undefined) continue;
      quote.attrSet('class', `${MARKERS.alert} ${MARKERS.alert}-${match[1].toLowerCase()}`);
      inline.content = inline.content.slice(match[0].length);
      // The marker alone on its paragraph: the alert's text follows it.
      if (inline.content === '') tokens.splice(index + 1, 3);
    }
  });

  // Task lists are the GFM extension the default parser does not include.
  parser.core.ruler.after('inline', 'task_list_items', (state) => {
    for (const [index, token] of state.tokens.entries()) {
      if (
        token.type !== 'inline' ||
        state.tokens[index - 1]?.type !== 'paragraph_open' ||
        state.tokens[index - 2]?.type !== 'list_item_open'
      )
        continue;
      const match = /^\[([ xX])\][ \t]+/.exec(token.content);
      const children = token.children;
      const first = children?.[0];
      if (match === null || children === null || first?.type !== 'text') continue;
      state.tokens[index - 2]?.attrSet('class', MARKERS.taskItem);
      const marker = new state.Token('task_marker', '', 0);
      marker.content = match[1] === ' ' ? 'unchecked' : 'checked';
      first.content = first.content.slice(match[0].length);
      children.unshift(marker);
    }
  });
  parser.renderer.rules.task_marker = (tokens, index) =>
    `<span class="${MARKERS.task} ${MARKERS.task}-${tokens[index]?.content ?? 'unchecked'}"></span>`;

  // Emoji codes, outside code and automatic links. The table is loaded on
  // demand (see `renderMarkdownHtml`); until then a code stays text.
  if (emoji !== null) {
    parser.core.ruler.after('linkify', 'emoji_codes', (state) => {
      for (const token of state.tokens) {
        if (token.type !== 'inline' || token.children === null) continue;
        let autolink = 0;
        const children: MarkdownToken[] = [];
        for (const child of token.children) {
          if (child.info === 'auto') autolink += child.nesting;
          if (child.type !== 'text' || autolink > 0 || !child.content.includes(':')) {
            children.push(child);
            continue;
          }
          const content = child.content;
          let last = 0;
          const text = (from: number, to: number): void => {
            if (to <= from) return;
            const part = new state.Token('text', '', 0);
            part.content = content.slice(from, to);
            children.push(part);
          };
          for (const match of content.matchAll(EMOJI_CODE)) {
            const character = emoji[(match[1] ?? '').toLowerCase()];
            // Not inside a word: `a:b:c` is a ratio, not the letter B.
            if (
              character === undefined ||
              LETTER_OR_DIGIT.test(content[match.index - 1] ?? '') ||
              LETTER_OR_DIGIT.test(content[match.index + match[0].length] ?? '')
            )
              continue;
            text(last, match.index);
            const glyph = new state.Token('text', '', 0);
            glyph.content = character;
            children.push(glyph);
            last = match.index + match[0].length;
          }
          text(last, content.length);
        }
        token.children = children;
      }
    });
  }

  // Maths: `$...$`, `` $`...`$ `` and `$$...$$` in a line, with GitHub's
  // guards so that prices and shell variables stay text.
  parser.inline.ruler.after('escape', 'math_inline', (state, silent) => {
    const { src, pos } = state;
    if (src.charCodeAt(pos) !== 0x24) return false;
    const before = src[pos - 1] ?? '';
    if (before === '$' || LETTER_OR_DIGIT.test(before)) return false;
    const [open, close] = src.startsWith('$$', pos)
      ? ['$$', '$$']
      : src.startsWith('$`', pos)
        ? ['$`', '`$']
        : ['$', '$'];
    const start = pos + open.length;
    const end = src.indexOf(close, start);
    if (end <= start || end - start > MAX_INLINE_MATH) return false;
    const content = src.slice(start, end);
    const after = src[end + close.length] ?? '';
    if (open === '$' && (/^\s|\s$/.test(content) || after === '$')) return false;
    if (LETTER_OR_DIGIT.test(after)) return false;
    if (!silent) {
      const token = state.push('math_inline', 'span', 0);
      token.content = content;
      token.markup = open;
    }
    state.pos = end + close.length;
    return true;
  });
  parser.renderer.rules.math_inline = (tokens, index) => {
    const token = tokens[index];
    const display = token?.markup === '$$' ? ` ${MARKERS.mathDisplay}` : '';
    return `<span class="${MARKERS.math}${display}">${escapeHtml(token?.content ?? '')}</span>`;
  };

  // A block of maths between two `$$` lines (or on one line). An open block
  // that is not closed yet stays text: nothing disappears while text streams.
  parser.block.ruler.before(
    'fence',
    'math_block',
    (state, startLine, endLine, silent) => {
      const start = (state.bMarks[startLine] ?? 0) + (state.tShift[startLine] ?? 0);
      if ((state.sCount[startLine] ?? 0) - state.blkIndent >= 4) return false;
      if (!state.src.startsWith('$$', start)) return false;
      const first = state.src.slice(start + 2, state.eMarks[startLine]).trimEnd();
      const lines: string[] = [];
      let last = startLine;
      if (first.endsWith('$$') && first.length > 2) {
        lines.push(first.slice(0, -2));
      } else {
        lines.push(first);
        let closed = false;
        const limit = Math.min(endLine, startLine + MAX_MATH_BLOCK_LINES);
        for (last = startLine + 1; last < limit; last += 1) {
          const line = state.src
            .slice((state.bMarks[last] ?? 0) + (state.tShift[last] ?? 0), state.eMarks[last])
            .trimEnd();
          if (line.endsWith('$$')) {
            lines.push(line.slice(0, -2));
            closed = true;
            break;
          }
          lines.push(line);
        }
        if (!closed) return false;
      }
      if (silent) return true;
      const token = state.push('math_block', 'div', 0);
      token.block = true;
      token.content = lines.join('\n').trim();
      token.map = [startLine, last + 1];
      token.markup = '$$';
      state.line = last + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
  parser.renderer.rules.math_block = (tokens, index) =>
    `<div class="${MARKERS.mathBlock}">${escapeHtml(tokens[index]?.content ?? '')}</div>\n`;

  // Footnotes: the plugin's structure, with our markers and plain numbers.
  parser.renderer.rules.footnote_ref = (tokens, index, options, env, self) => {
    const token = tokens[index];
    const meta = token?.meta as { id: number; subId: number } | undefined;
    const name = self.rules.footnote_anchor_name?.(tokens, index, options, env, self) ?? '';
    const reference = meta !== undefined && meta.subId > 0 ? `${name}:${String(meta.subId)}` : name;
    return `<sup class="${MARKERS.footnoteRef}"><a href="#fn${name}" id="fnref${reference}">${String((meta?.id ?? 0) + 1)}</a></sup>`;
  };
  parser.renderer.rules.footnote_block_open = () => `<section class="${MARKERS.footnotes}"><ol>\n`;
  parser.renderer.rules.footnote_block_close = () => '</ol></section>\n';
  parser.renderer.rules.footnote_anchor = (tokens, index, options, env, self) => {
    const meta = tokens[index]?.meta as { subId: number } | undefined;
    const name = self.rules.footnote_anchor_name?.(tokens, index, options, env, self) ?? '';
    const reference = meta !== undefined && meta.subId > 0 ? `${name}:${String(meta.subId)}` : name;
    return ` <a href="#fnref${reference}" class="${MARKERS.footnoteBackref}">\u21a9\uFE0E</a>`;
  };

  // In chat an image is never loaded: it stays the link it always was.
  const documentImage = parser.renderer.rules.image;
  parser.renderer.rules.image = (tokens, index, options, env: RenderEnvironment, self) => {
    if (env.profile === 'document' && documentImage !== undefined)
      return documentImage(tokens, index, options, env, self);
    const token = tokens[index];
    const alt = escapeHtml(self.renderInlineAsText(token?.children ?? [], options, env) || 'Image');
    let depth = 0;
    for (const earlier of tokens.slice(0, index)) {
      if (earlier.type === 'link_open') depth += 1;
      else if (earlier.type === 'link_close') depth -= 1;
    }
    // Inside a link already: a link in a link is not HTML.
    return depth > 0 ? alt : `<a href="${escapeHtml(token?.attrGet('src') ?? '')}">${alt}</a>`;
  };

  // Last, on the finished tokens.
  parser.core.ruler.push('finish', (state) => {
    const refused = REFUSED_TAG[(state.env as RenderEnvironment).profile];
    const slug = createSlugger();
    for (const [index, token] of state.tokens.entries()) {
      if (token.type === 'html_block') {
        // A tag outside the allow-list is the text it was written as
        // (`Array<string>` in prose stays visible). The sanitiser, not this
        // rule, is what keeps the page safe.
        token.content = token.content.replace(refused, '&lt;');
      } else if (token.type === 'heading_open') {
        const text = (state.tokens[index + 1]?.children ?? [])
          .map((child) =>
            child.type === 'text' || child.type === 'code_inline' ? child.content : '',
          )
          .join('');
        const id = slug(text);
        if (id !== '') token.attrSet('id', id);
      } else if (token.type === 'th_open' || token.type === 'td_open') {
        // Column alignment as an attribute: `style` does not pass the sanitiser.
        const align = /^text-align:(left|center|right)$/.exec(token.attrGet('style') ?? '')?.[1];
        token.attrs = (token.attrs ?? []).filter(([name]) => name !== 'style');
        if (align !== undefined) token.attrSet('align', align);
      }
      for (const child of token.children ?? []) {
        if (child.type === 'html_inline') child.content = child.content.replace(refused, '&lt;');
      }
    }
  });

  return parser;
}

let parser = createParser(null);
let version = 0;
let emojiLoad: Promise<void> | null = null;
const listeners = new Set<() => void>();

/**
 * Loads the emoji table once, when a text first holds an emoji code: it
 * stays out of the main bundle.
 *
 * @returns Settles when the table is in use (or could not be loaded: codes
 *   then stay text).
 */
export function loadMarkdownEmoji(): Promise<void> {
  emojiLoad ??= import('markdown-it-emoji/lib/data/full.mjs').then(
    (table) => {
      parser = createParser(table.default);
      version += 1;
      for (const listener of listeners) listener();
    },
    () => undefined,
  );
  return emojiLoad;
}

/**
 * Subscribes to changes of the parser (the emoji table arriving), for
 * `useSyncExternalStore`.
 *
 * @param listener - Called after each change.
 * @returns Unsubscribes.
 */
export function subscribeMarkdownParser(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Version of the parser, changing when what it renders changes.
 * @returns A number to key cached renderings on.
 */
export function markdownParserVersion(): number {
  return version;
}

/**
 * Turns Markdown into HTML text that is NOT safe yet: raw HTML of the
 * accepted elements passes through, with whatever attributes it carries.
 * `sanitizeMarkdownHtml` must read it before anything is drawn.
 *
 * @param text - Markdown, possibly still streaming.
 * @param profile - Who wrote it.
 * @param breaks - False joins the lines of a paragraph (a Markdown file);
 *   true, the default, keeps each line break (a message, a comment).
 * @returns HTML text for the sanitiser.
 */
export function renderMarkdownHtml(text: string, profile: MarkdownProfile, breaks = true): string {
  if (emojiLoad === null && text.includes(':') && text.search(EMOJI_CODE) !== -1) {
    void loadMarkdownEmoji();
  }
  return parser.render(text, { profile, breaks } satisfies RenderEnvironment);
}
