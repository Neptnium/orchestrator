/**
 * Who wrote a Markdown text, which decides what its rendering may load.
 *
 * - `chat`: an agent's or a user's message, a workspace file, instructions,
 *   a review comment. Nothing in it may make the browser fetch a URL the
 *   text chose: a prompt-injected agent could put a secret in that URL.
 * - `document`: a body or a comment written on the git host or the issue
 *   tracker. Its images may load, through the host's own image proxy.
 */
export type MarkdownProfile = 'chat' | 'document';

/**
 * Elements a Markdown text may write as raw HTML, in every profile
 * (GitHub's list, without forms, media, frames and anything that scripts or
 * styles). An element outside the profile's list is shown as the text it
 * was written as.
 */
export const SAFE_ELEMENTS: readonly string[] = [
  'a',
  'abbr',
  'b',
  'bdo',
  'blockquote',
  'br',
  'caption',
  'cite',
  'code',
  'dd',
  'del',
  'details',
  'dfn',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'section',
  'small',
  'span',
  'strike',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'tt',
  'ul',
  'var',
  'wbr',
];

/** Elements only a `document` may write: they load a remote image. */
export const DOCUMENT_ELEMENTS: readonly string[] = ['img', 'picture', 'source'];

/**
 * Attributes kept on those elements. `class` is only read by the renderer
 * (code language, its own markers) and never reaches the page; `id` and
 * `name` are prefixed by the sanitiser. No `style`, no event handler, no
 * `data-*` or `aria-*`.
 */
export const SAFE_ATTRIBUTES: readonly string[] = [
  'align',
  'alt',
  'class',
  'colspan',
  'dir',
  'height',
  'href',
  'id',
  'lang',
  'media',
  'name',
  'open',
  'reversed',
  'rowspan',
  'src',
  'srcset',
  'start',
  'title',
  'valign',
  'width',
];

/**
 * The elements a profile accepts.
 *
 * @param profile - Who wrote the text.
 * @returns Lower-case element names.
 */
export function allowedElements(profile: MarkdownProfile): readonly string[] {
  return profile === 'document' ? [...SAFE_ELEMENTS, ...DOCUMENT_ELEMENTS] : SAFE_ELEMENTS;
}

/**
 * Allows only explicit HTTP, HTTPS and email destinations in rendered links.
 * @param href - The link as written.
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

/**
 * Allows only an HTTPS (or HTTP) address without credentials as an image.
 * No `data:`: a host's own rendering refuses it too, and an inline image
 * of any size and type would bypass the image proxy.
 *
 * @param source - The image address as written.
 * @returns The address, or null.
 */
export function safeImageSource(source: string): string | null {
  const url = URL.parse(source);
  if (url === null || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null;
  return url.username === '' && url.password === '' ? url.href : null;
}
