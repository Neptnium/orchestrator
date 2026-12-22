import { z } from 'zod';
import { PROVIDER_IMAGE_SOURCES } from './content-security-policy.js';

/** Most image addresses, and most references, kept for one Markdown body. */
export const MAX_RENDERED_MARKDOWN_ENTRIES = 200;

/** Longest image address kept (a signed address carries a token). */
export const MAX_RENDERED_IMAGE_URL_LENGTH = 4096;

/**
 * Tells whether an address is one of {@link PROVIDER_IMAGE_SOURCES}: the
 * only remote places an image of a provider document is loaded from, and
 * the same list the application's Content-Security-Policy allows.
 *
 * @remarks
 * GitHub rewrites every third-party image of a body to its proxy (the
 * address is signed by GitHub) and serves uploads from its own stores.
 * Nobody but GitHub sees what these hosts are asked, so an address written
 * by an agent cannot carry a secret to a third party through them, and the
 * reader's address never reaches the host of a third-party image.
 *
 * @param address - An absolute address.
 * @returns True for an HTTPS address under one of the sources, without
 *   credentials or port.
 */
export function isProviderImageUrl(address: string): boolean {
  const url = URL.parse(address);
  if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.port !== '')
    return false;
  return PROVIDER_IMAGE_SOURCES.some((source) => {
    const allowed = new URL(source);
    return url.hostname === allowed.hostname && url.pathname.startsWith(allowed.pathname);
  });
}

/**
 * What the provider's own rendering resolved in one Markdown body, sent next
 * to the body so that the application draws it the way the provider does
 * without guessing: where each image is served from, and which pieces of
 * text are references.
 */
export const RenderedMarkdownSchema = z.object({
  /**
   * Images: the address written in the body, and the address the provider
   * serves it from (its proxy for a third-party image, a short-lived signed
   * address for an upload of a private repository). The application loads an
   * image only from `url`, and only when {@link isProviderImageUrl} accepts it.
   */
  images: z
    .array(
      z.object({
        /** Address as written in the body. */
        source: z.string().min(1).max(MAX_RENDERED_IMAGE_URL_LENGTH),
        /** Address the provider serves it from. */
        url: z.string().min(1).max(MAX_RENDERED_IMAGE_URL_LENGTH),
      }),
    )
    .max(MAX_RENDERED_MARKDOWN_ENTRIES),
  /**
   * References the provider linked: the text as it stands in the body
   * (`#12`, `owner/repo#12`, a short commit SHA, `@login`) and its page.
   */
  links: z
    .array(
      z.object({
        /** The reference as written. */
        text: z.string().min(1).max(200),
        /** Its page on the provider. */
        url: z.url({ protocol: /^https$/ }).max(2048),
      }),
    )
    .max(MAX_RENDERED_MARKDOWN_ENTRIES),
});

/** Images and references the provider resolved in a Markdown body. */
export type RenderedMarkdown = z.infer<typeof RenderedMarkdownSchema>;
