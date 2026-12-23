import DOMPurify, { type Config } from 'dompurify';
import { allowedElements, SAFE_ATTRIBUTES, type MarkdownProfile } from './policy';

/** Prefix the sanitiser puts on every `id` and `name` a text writes. */
export const CONTENT_ID_PREFIX = 'user-content-';

/**
 * Destinations kept on `href` and `src`: HTTP, HTTPS, email, no scheme at
 * all (a fragment, a workspace path), or a workspace file with its line
 * (`README.md:42`, which reads like a scheme but never like a script one).
 * The renderer decides again, per element, what it does with each: only
 * HTTP, HTTPS and email ever become a link to follow.
 */
const ALLOWED_URI =
  /^(?:(?:https?|mailto):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$)|(?!\w*script:|data:)[\w.%/-]+:[1-9]\d*$)/i;

function configOf(profile: MarkdownProfile): Config & { RETURN_DOM_FRAGMENT: true } {
  return {
    ALLOWED_TAGS: [...allowedElements(profile)],
    ALLOWED_ATTR: [...SAFE_ATTRIBUTES],
    ALLOWED_URI_REGEXP: ALLOWED_URI,
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    // `id` and `name` get the `user-content-` prefix: they cannot shadow a
    // property of `document` or `window`, nor an id of the application.
    SANITIZE_NAMED_PROPS: true,
    SANITIZE_DOM: true,
    // A refused element leaves its text (except the ones whose text is code
    // or style, which the sanitiser drops whole).
    KEEP_CONTENT: true,
    // Nodes of an inert document: nothing in them loads or runs.
    RETURN_DOM_FRAGMENT: true,
  };
}

const CONFIGS: Record<MarkdownProfile, Config & { RETURN_DOM_FRAGMENT: true }> = {
  chat: configOf('chat'),
  document: configOf('document'),
};

/** Attributes that hold an address. */
const ADDRESS_ATTRIBUTES = new Set(['href', 'src', 'srcset']);

type Purifier = ReturnType<typeof DOMPurify>;
let purifier: Purifier | null = null;

/** The sanitiser of this module: its own instance, so its hook touches no other use. */
function sanitiser(): Purifier {
  if (purifier === null) {
    purifier = DOMPurify(window);
    // The library lets `data:` through on `src` of images and media. Nothing
    // here takes an inline resource: no `data:` address at all.
    purifier.addHook('uponSanitizeAttribute', (_node, data) => {
      if (ADDRESS_ATTRIBUTES.has(data.attrName) && /^\s*data:/i.test(data.attrValue)) {
        data.keepAttr = false;
      }
    });
  }
  return purifier;
}

/**
 * Parses the parser's HTML into a sanitised tree: only the profile's
 * elements and the safe attributes remain, comments are gone, and `id` /
 * `name` are prefixed.
 *
 * @remarks
 * The nodes belong to the sanitiser's inert document: an image in them does
 * not load and nothing runs. The renderer reads them to build React
 * elements from its own table and never inserts them, or any HTML text,
 * into the page: nothing is parsed a second time, which is the step
 * mutation XSS needs. Where the sanitiser cannot work (no DOM), or gives
 * anything but a tree, the result is the HTML as plain text: it fails
 * closed.
 *
 * @param html - Output of `renderMarkdownHtml`.
 * @param profile - Who wrote the text.
 * @returns The sanitised nodes.
 */
export function sanitizeMarkdownHtml(html: string, profile: MarkdownProfile): DocumentFragment {
  const instance = sanitiser();
  // An unsupported environment makes the library return its input untouched.
  const clean: unknown = instance.isSupported ? instance.sanitize(html, CONFIGS[profile]) : null;
  if (typeof clean === 'object' && clean !== null && (clean as Node).nodeType === 11) {
    return clean as DocumentFragment;
  }
  const fallback = document.createDocumentFragment();
  fallback.append(html);
  return fallback;
}
