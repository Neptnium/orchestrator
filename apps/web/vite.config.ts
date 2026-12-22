import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { WEB_BUILD_ID_FILE } from '../../packages/protocol/src/web-build.ts';
import { notificationsWorkerPlugin } from './src/features/notifications/vite-plugin.ts';
import { webManifestPlugin } from './vite-plugins/web-manifest.ts';

/** URL of the API server the dev server proxies `/api` to. */
const API_TARGET = process.env.ORCH_WEB_API_TARGET ?? 'http://localhost:3000';

/**
 * Id of this build: new at every build, not a secret (a time and random
 * bytes, no commit, path or host). The bundle knows it (`__ORCH_BUILD_ID__`)
 * and the server, which serves this output, reads it from
 * `dist/build-id` and sends it on every API answer; a tab whose bundle
 * differs asks to reload (`src/lib/web-build.ts`).
 */
const BUILD_ID = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

/**
 * Writes {@link BUILD_ID} into the build output for the server to read.
 *
 * @returns The plugin, for builds only.
 */
function buildIdPlugin(): Plugin {
  return {
    name: 'orch-build-id',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: WEB_BUILD_ID_FILE, source: `${BUILD_ID}\n` });
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    webManifestPlugin(),
    notificationsWorkerPlugin(),
    buildIdPlugin(),
  ],
  define: {
    // The build's id; null in the dev server, which never asks to reload.
    __ORCH_BUILD_ID__: JSON.stringify(command === 'build' ? BUILD_ID : null),
    // Dev-only routes (/dev/ui): in the dev server, and in a production build
    // only when ORCH_WEB_DEV_ROUTES=1 (never for a deployed build).
    __ORCH_DEV_ROUTES__: JSON.stringify(
      command === 'serve' || process.env.ORCH_WEB_DEV_ROUTES === '1',
    ),
  },
  resolve: {
    alias: {
      '@app/protocol': fileURLToPath(
        new URL('../../packages/protocol/src/index.ts', import.meta.url),
      ),
    },
  },
  server: {
    proxy: {
      // Also proxies the SSE stream: http-proxy streams the response as is.
      '/api': { target: API_TARGET, changeOrigin: false, ws: true },
    },
  },
  preview: {
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: false, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
}));
