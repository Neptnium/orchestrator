import {
  isProviderImageUrl,
  MAX_RENDERED_IMAGE_URL_LENGTH,
  MAX_RENDERED_MARKDOWN_ENTRIES,
  type RenderedMarkdown,
} from '@app/protocol';
import { secrets } from '../common/secrets.js';

/**
 * Media type that makes GitHub answer an issue, a comment or a pull request
 * with `body_html` next to `body`: its own rendering of the Markdown.
 */
export const GITHUB_FULL_MEDIA_TYPE = 'application/vnd.github.full+json';

/** Longest rendering read: well above what a body of the document's size renders to. */
const MAX_RENDERED_HTML_LENGTH = 2_000_000;

/** Classes GitHub puts on the references it resolved. */
const REFERENCE_CLASSES = ['issue-link', 'commit-link', 'user-mention', 'team-mention'];

/** An `<img>`, `<source>` or `<a>` start tag, and for `<a>` what it holds up to its end tag. */
const TAG = /<(img|source)\b([^>]*)>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
/** One attribute. GitHub's serialiser always writes double quotes. */
const ATTRIBUTE = /([a-z][\w:-]*)="([^"]*)"/gi;
/** The identifier of an uploaded file, in the address written and in the signed one. */
const UPLOAD_ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
/** Addresses of uploads as a body writes them. */
const UPLOAD_URL =
  /https:\/\/(?:github\.com\/(?:user-attachments\/assets|[\w.-]+\/[\w.-]+\/assets\/\d+)|user-images\.githubusercontent\.com\/\d+)\/[\w.-]+/gi;

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function decode(text: string): string {
  return text.replace(
    /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/gi,
    (entity, hex, decimal, name) => {
      if (typeof name === 'string') return ENTITIES[name.toLowerCase()] ?? entity;
      const code = typeof hex === 'string' ? Number.parseInt(hex, 16) : Number(decimal);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    },
  );
}

function attributesOf(text: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of text.matchAll(ATTRIBUTE)) {
    if (match[1] !== undefined && match[2] !== undefined) {
      attributes.set(match[1].toLowerCase(), decode(match[2]));
    }
  }
  return attributes;
}

/**
 * Reads, in GitHub's own rendering of a Markdown body, what the application
 * cannot know by itself: where each image is served from, and which pieces
 * of text are references.
 *
 * @remarks
 * Images: GitHub rewrites a third-party image to its image proxy and names
 * the written address in `data-canonical-src`; it serves an upload of a
 * private repository from a signed address that lasts five minutes, matched
 * to the address written in the body by the upload's identifier. Only an
 * address `isProviderImageUrl` accepts is kept, so nothing in a body can
 * name another host. References: the links GitHub marks as an issue, pull
 * request or discussion, a commit, a person or a team, kept only on the
 * origin of the repository. The HTML is machine-written and read with two
 * patterns; a shape they miss loses a hint, never safety, since every
 * address is checked.
 *
 * @param html - `body_html` of the answer; null or undefined when GitHub sent none.
 * @param body - The Markdown body, to match uploads.
 * @param origin - Origin of the repository's web pages (`https://github.com`).
 * @returns The images and references, or undefined without the rendering
 *   (the application then links references by rule and loads no image it
 *   cannot check).
 */
export function renderedMarkdownOf(
  html: string | null | undefined,
  body: string,
  origin: string,
): RenderedMarkdown | undefined {
  if (html === null || html === undefined || html.length > MAX_RENDERED_HTML_LENGTH)
    return undefined;
  const uploads = new Map<string, string>();
  for (const [written] of body.matchAll(UPLOAD_URL)) {
    const id = written.match(UPLOAD_ID)?.at(-1)?.toLowerCase();
    if (id !== undefined && !uploads.has(id)) uploads.set(id, written);
  }
  const images = new Map<string, string>();
  const links = new Map<string, { text: string; url: string }>();
  const image = (served: string | undefined, written: string | undefined): void => {
    if (served === undefined || served.length > MAX_RENDERED_IMAGE_URL_LENGTH) return;
    if (!isProviderImageUrl(served)) return;
    const id = new URL(served).pathname.match(UPLOAD_ID)?.at(-1)?.toLowerCase();
    const source = written ?? (id === undefined ? undefined : uploads.get(id));
    if (source === undefined || source === served || source.length > MAX_RENDERED_IMAGE_URL_LENGTH)
      return;
    if (images.size < MAX_RENDERED_MARKDOWN_ENTRIES && !images.has(source)) {
      images.set(source, served);
    }
  };
  for (const match of html.matchAll(TAG)) {
    const [, tag, mediaAttributes, anchorAttributes, inner] = match;
    if (tag !== undefined) {
      const attributes = attributesOf(mediaAttributes ?? '');
      const served =
        tag.toLowerCase() === 'img'
          ? attributes.get('src')
          : attributes
              .get('srcset')
              ?.trim()
              .split(/[\s,]+/)[0];
      image(served, attributes.get('data-canonical-src'));
      continue;
    }
    const attributes = attributesOf(anchorAttributes ?? '');
    const classes = (attributes.get('class') ?? '').split(/\s+/);
    if (classes.some((name) => REFERENCE_CLASSES.includes(name))) {
      const url = attributes.get('href');
      const text = decode((inner ?? '').replace(/<[^>]*>/g, '')).trim();
      const page = url === undefined ? null : URL.parse(url);
      if (
        url !== undefined &&
        page?.origin === origin &&
        url.length <= 2048 &&
        text !== '' &&
        text.length <= 200 &&
        links.size < MAX_RENDERED_MARKDOWN_ENTRIES
      ) {
        links.set(`${text}\n${url}`, { text, url });
      }
    }
    // An image inside a link (GitHub wraps each one): read what the link holds.
    for (const nested of (inner ?? '').matchAll(/<(img|source)\b([^>]*)>/gi)) {
      const nestedAttributes = attributesOf(nested[2] ?? '');
      image(
        nested[1]?.toLowerCase() === 'img'
          ? nestedAttributes.get('src')
          : nestedAttributes
              .get('srcset')
              ?.trim()
              .split(/[\s,]+/)[0],
        nestedAttributes.get('data-canonical-src'),
      );
    }
  }
  return {
    images: Array.from(images, ([source, url]) => ({ source, url })),
    links: Array.from(links.values()),
  };
}

/**
 * Keeps what a host's rendering resolved, without any entry a known secret
 * appears in (a redacted address would no longer be the host's), for the
 * document that carries it to the application.
 *
 * @param rendered - Images and references of a body, when the host said.
 * @returns The field to spread into the document; empty without a rendering.
 */
export function renderedField(rendered: RenderedMarkdown | undefined): {
  rendered?: RenderedMarkdown;
} {
  if (rendered === undefined) return {};
  const clean = (text: string): boolean => secrets.redact(text) === text;
  return {
    rendered: {
      images: rendered.images
        .filter(({ source, url }) => clean(source) && clean(url))
        .slice(0, MAX_RENDERED_MARKDOWN_ENTRIES),
      links: rendered.links
        .filter(({ text, url }) => clean(text) && clean(url))
        .slice(0, MAX_RENDERED_MARKDOWN_ENTRIES),
    },
  };
}
