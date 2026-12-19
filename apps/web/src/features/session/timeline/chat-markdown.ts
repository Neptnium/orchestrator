import MarkdownIt from 'markdown-it';

const parser = new MarkdownIt({ html: false, linkify: true });
type MarkdownToken = ReturnType<typeof parser.parse>[number];

/**
 * Allows only explicit HTTP, HTTPS and email destinations in rendered chat links.
 * @param href - The normalized link from the Markdown parser.
 * @returns The safe destination, or null when it should render as text.
 */
export function safeMarkdownHref(href: string): string | null {
  try {
    const { protocol } = new URL(href);
    if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') return href;
  } catch {
    // Relative and malformed links have no supported destination.
  }
  return null;
}

parser.validateLink = (href) => safeMarkdownHref(href) !== null;

/** Text an automatic link may start with: a scheme, or the `www.` host prefix. */
const LINKABLE_TEXT = /^(?:[a-z][a-z0-9+.-]*:|www\.)/i;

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
    state.tokens[index - 2]?.attrSet('class', 'task-list-item');
    const marker = new state.Token('task_marker', '', 0);
    marker.content = match[1] === ' ' ? 'unchecked' : 'checked';
    first.content = first.content.slice(match[0].length);
    children.unshift(marker);
  }
});

/** A parsed Markdown token and the inline or block tokens it contains. */
export interface MarkdownNode {
  token: MarkdownToken;
  children: MarkdownNode[];
}

function nestTokens(tokens: readonly MarkdownToken[]): MarkdownNode[] {
  const nodes: MarkdownNode[] = [];
  const stack = [nodes];
  for (const token of tokens) {
    if (token.nesting === -1) {
      stack.pop();
      continue;
    }
    const children = token.children === null ? [] : nestTokens(token.children);
    stack.at(-1)?.push({ token, children });
    if (token.nesting === 1) stack.push(children);
  }
  return nodes;
}

/**
 * Parses chat Markdown, including incomplete spans and fences during streaming.
 * @param text - Possibly partial chat text.
 * @returns Nested tokens for rendering as React elements.
 */
export function parseChatMarkdown(text: string): MarkdownNode[] {
  return nestTokens(parser.parse(text, {}));
}
