import type { Plugin } from 'vite';
// Relative import on purpose: Vite bundles its config before aliases exist,
// and naming.ts has no dependencies.
import { APP_DISPLAY_NAME, APP_SLUG } from '../../../packages/protocol/src/naming.ts';

/** Background color of the app shell and splash screen (zinc-900). */
const MANIFEST_BACKGROUND_COLOR = '#18181b';

/** Browser UI color of the installed app (zinc-900). */
const MANIFEST_THEME_COLOR = '#18181b';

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
 * touches this file.
 *
 * @returns The manifest object.
 */
export function buildWebManifest(): WebManifest {
  return {
    name: APP_DISPLAY_NAME,
    short_name: APP_DISPLAY_NAME.length <= 12 ? APP_DISPLAY_NAME : APP_SLUG,
    id: '/',
    start_url: '/',
    scope: '/',
    display: 'standalone',
    theme_color: MANIFEST_THEME_COLOR,
    background_color: MANIFEST_BACKGROUND_COLOR,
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
 * app name into `index.html` (`%APP_DISPLAY_NAME%` placeholders).
 *
 * @returns The plugin.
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
      return html.replaceAll('%APP_DISPLAY_NAME%', escapeHtml(APP_DISPLAY_NAME));
    },
  };
}
