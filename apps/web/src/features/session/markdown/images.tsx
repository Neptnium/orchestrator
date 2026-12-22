import { isProviderImageUrl, type RenderedMarkdown } from '@app/protocol';
import { useState, type CSSProperties } from 'react';
import type { AppTheme } from '../../../ui/use-app-theme';
import { cx } from '../../../ui/cx';
import { MarkdownLink } from './links';
import { safeImageSource } from './policy';

/**
 * Where an image written in a document is loaded from.
 * @returns An address on the provider's image hosts, or null: the image is
 *   then a link, as in chat.
 */
export type ImageResolver = (source: string) => string | null;

function comparable(address: string): string {
  return URL.parse(address)?.href ?? address;
}

/**
 * Builds the image resolver of a provider document.
 *
 * @remarks
 * An image loads only from the provider's own image hosts
 * (`isProviderImageUrl`): the address the provider's rendering serves it
 * from (its proxy for a third-party image, a signed address for an upload of
 * a private repository), or the written address when it already is on those
 * hosts. Anything else stays a link: the application never asks a
 * third-party host for an image, so that host learns nothing about the
 * reader.
 *
 * @param rendered - What the provider resolved in the body, when it said.
 * @returns The resolver.
 */
export function imageResolver(rendered: RenderedMarkdown | undefined): ImageResolver {
  const served = new Map(
    (rendered?.images ?? []).map(({ source, url }) => [comparable(source), url]),
  );
  return (source) => {
    const address = served.get(comparable(source)) ?? source;
    return isProviderImageUrl(address) ? address : null;
  };
}

/** A length attribute as written: pixels, or a percentage. */
function lengthOf(value: string | null): number | string | undefined {
  if (value === null) return undefined;
  const match = /^\s*(\d{1,5})(%|px)?\s*$/.exec(value);
  if (match?.[1] === undefined) return undefined;
  return match[2] === '%' ? `${match[1]}%` : Number(match[1]);
}

/** What an `<img>` element says about its image. */
export interface ImageAttributes {
  /** Address as written; null when it is not an HTTP(S) address. */
  source: string | null;
  /** Alternative text. */
  alt: string;
  /** Tooltip. */
  title: string | undefined;
  /** Width in pixels or as a percentage. */
  width: number | string | undefined;
  /** Height in pixels or as a percentage. */
  height: number | string | undefined;
  /** Side it floats on. */
  float: 'left' | 'right' | undefined;
}

/**
 * Reads the attributes of a sanitised `<img>`.
 * @param image - The element.
 * @returns Its address, texts, size and float.
 */
export function imageAttributes(image: Element): ImageAttributes {
  const align = image.getAttribute('align')?.toLowerCase();
  return {
    source: safeImageSource(image.getAttribute('src') ?? ''),
    alt: image.getAttribute('alt') ?? '',
    title: image.getAttribute('title') ?? undefined,
    width: lengthOf(image.getAttribute('width')),
    height: lengthOf(image.getAttribute('height')),
    float: align === 'left' || align === 'right' ? align : undefined,
  };
}

function mediaMatches(media: string | null, theme: AppTheme): boolean {
  if (media === null || media.trim() === '') return true;
  const scheme = /\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/i.exec(media)?.[1];
  // The application's theme, not the system's.
  if (scheme !== undefined) return scheme.toLowerCase() === theme;
  try {
    return window.matchMedia(media).matches;
  } catch {
    return false;
  }
}

/**
 * Chooses the image of a `<picture>`: the first `<source>` whose media query
 * matches, with `prefers-color-scheme` read against the application's theme,
 * else its `<img>`. Only that one address is ever loaded, through an `<img>`:
 * no `<source>` reaches the page.
 *
 * @param picture - The sanitised element.
 * @param theme - The application's theme.
 * @returns The attributes of its `<img>` with the chosen address, or null
 *   when the picture has no `<img>`.
 */
export function pictureImage(picture: Element, theme: AppTheme): ImageAttributes | null {
  const image = Array.from(picture.children).find((child) => child.localName === 'img');
  if (image === undefined) return null;
  const attributes = imageAttributes(image);
  for (const source of picture.children) {
    if (source.localName !== 'source' || !mediaMatches(source.getAttribute('media'), theme))
      continue;
    const first = (source.getAttribute('srcset') ?? '').trim().split(/[\s,]+/)[0] ?? '';
    const chosen = safeImageSource(first);
    if (chosen !== null) return { ...attributes, source: chosen };
  }
  return attributes;
}

/**
 * GitHub's theme fragments on an image address: `#gh-dark-mode-only` and
 * `#gh-light-mode-only` show the image in one theme only.
 *
 * @param source - The address as written.
 * @param theme - The application's theme.
 * @returns False when the image is for the other theme.
 */
export function shownInTheme(source: string, theme: AppTheme): boolean {
  const only = /#gh-(dark|light)-mode-only$/.exec(source)?.[1];
  return only === undefined || only === theme;
}

/** Props of {@link MarkdownImage}. */
export interface MarkdownImageProps {
  /** Address it is loaded from (on the provider's image hosts). */
  src: string;
  /** What the `<img>` element said. */
  attributes: ImageAttributes;
  /** True inside a link: the fallback is then text, the link stays the link. */
  linked: boolean;
  /** Called when the image cannot be loaded (a signed address that expired). */
  onError?: (src: string) => void;
}

/**
 * An image of a provider document: sized and floated as written, never wider
 * than its column, loaded when it nears the viewport and without telling its
 * host which page asked. When it cannot be loaded, its alternative text
 * links to the address that was written.
 *
 * @param props - Address, attributes and context.
 * @returns The image, or its fallback.
 */
export function MarkdownImage({ src, attributes, linked, onError }: MarkdownImageProps) {
  const [failed, setFailed] = useState<string | null>(null);
  const { alt, title, width, height, float, source } = attributes;
  if (failed === src) {
    const label = alt === '' ? 'Image' : alt;
    return linked || source === null ? label : <MarkdownLink href={source}>{label}</MarkdownLink>;
  }
  const style: CSSProperties = {};
  if (typeof width === 'string') style.width = width;
  if (typeof height === 'string') style.height = height;
  return (
    <img
      src={src}
      alt={alt}
      title={title}
      width={typeof width === 'number' ? width : undefined}
      height={typeof height === 'number' ? height : undefined}
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      style={style}
      className={cx(
        'inline-block max-w-full align-middle',
        height === undefined && 'h-auto',
        float === 'left' && 'float-left mr-3',
        float === 'right' && 'float-right ml-3',
      )}
      onError={() => {
        setFailed(src);
        onError?.(src);
      }}
    />
  );
}
