import { readFileSync } from 'node:fs';
import type { Plugin } from 'vite';
// Relative import on purpose: Vite bundles its config before aliases exist,
// and naming.ts has no dependencies.
import { APP_DISPLAY_NAME, APP_SLUG } from '../../../packages/protocol/src/naming.ts';

/** The V2 design tokens (docs/design/v2/SPEC.md), the source of the app colours. */
const THEME_CSS = new URL('../src/ui/theme.css', import.meta.url);

/**
 * Reads a colour token of the V2 theme, so the manifest and the browser UI
 * colour follow the design tokens instead of copying them.
 *
 * @param css - Text of `src/ui/theme.css`.
 * @param token - Token name without the `--color-` prefix (`ground`).
 * @returns The colour, as written in the theme (`#0f1012`).
 * @throws Error when the theme has no such hex colour token.
 */
export function themeColor(css: string, token: string): string {
  const match = new RegExp(`--color-${token}:\\s*(#[0-9a-fA-F]{3,8})\\s*;`).exec(css);
  if (match?.[1] === undefined) throw new Error(`theme.css has no hex --color-${token} token`);
  return match[1];
}

/**
 * Colour of the window ground (`--color-ground`): the browser UI colour of
 * the installed app and its splash screen background, so the app opens on
 * the colour it is drawn on.
 *
 * @returns The colour.
 * @throws Error when the token is missing.
 */
export function groundColor(): string {
  return themeColor(readFileSync(THEME_CSS, 'utf8'), 'ground');
}

/** One icon of a web app manifest. */
export interface ManifestIcon {
  /** URL of the image, absolute from the site root. */
  src: string;
  /** Pixel size, `WxH`. */
  sizes: string;
  /** MIME type. */
  type: string;
  /** `any` or `maskable`. */
  purpose: string;
}

/** The subset of the web app manifest the app uses. */
export interface WebManifest {
  /** Full name of the app. */
  name: string;
  /** Short name shown under the home screen icon. */
  short_name: string;
  /** Unique identity of the app. */
  id: string;
  /** URL opened when the app is launched. */
  start_url: string;
  /** Navigation scope of the installed app. */
  scope: string;
  /** Display mode. */
  display: string;
  /** Browser UI color. */
  theme_color: string;
  /** Splash screen color. */
  background_color: string;
  /** Home screen and splash icons. */
  icons: ManifestIcon[];
}

/**
 * Builds the web app manifest from the naming constants.
 *
 * @remarks
 * The name comes from `APP_DISPLAY_NAME` and `APP_SLUG` so a rename never
 * touches this file; the colours come from the V2 tokens.
 *
 * @returns The manifest object.
 * @throws Error when the theme has no ground colour token.
 */
export function buildWebManifest(): WebManifest {
  return {
    name: APP_DISPLAY_NAME,
    short_name: APP_DISPLAY_NAME.length <= 12 ? APP_DISPLAY_NAME : APP_SLUG,
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: groundColor(),
    background_color: groundColor(),
    icons: [
      { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/icons/maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}

/**
 * Escapes text for use inside HTML text or a double-quoted attribute.
 *
 * @param text - Raw text.
 * @returns Escaped text.
 */
function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Vite plugin that serves and emits `manifest.webmanifest` and fills the
 * app name and theme colour into `index.html` (`%APP_DISPLAY_NAME%` and
 * `%THEME_COLOR%` placeholders).
 *
 * @returns The plugin.
 * @throws Error when the theme has no ground colour token.
 */
export function webManifestPlugin(): Plugin {
  const json = `${JSON.stringify(buildWebManifest(), null, 2)}\n`;
  return {
    name: 'app-web-manifest',
    configureServer(server) {
      server.middlewares.use('/manifest.webmanifest', (_req, res) => {
        res.setHeader('Content-Type', 'application/manifest+json');
        res.end(json);
      });
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: json });
    },
    transformIndexHtml(html) {
      return html
        .replaceAll('%APP_DISPLAY_NAME%', escapeHtml(APP_DISPLAY_NAME))
        .replaceAll('%THEME_COLOR%', escapeHtml(groundColor()));
    },
  };
}
