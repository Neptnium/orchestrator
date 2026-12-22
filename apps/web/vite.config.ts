import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { notificationsWorkerPlugin } from './src/features/notifications/vite-plugin.ts';
import { BUILD_ID_PLACEHOLDER, buildIdPlugin } from './vite-plugins/build-id.ts';
import { webManifestPlugin } from './vite-plugins/web-manifest.ts';

/** URL of the API server the dev server proxies `/api` to. */
const API_TARGET = process.env.ORCH_WEB_API_TARGET ?? 'http://localhost:3000';

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    webManifestPlugin(),
    notificationsWorkerPlugin(),
    buildIdPlugin(),
  ],
  define: {
    // The build's id, a hash of the built app stamped in by buildIdPlugin;
    // null in the dev server, which never asks to reload.
    __ORCH_BUILD_ID__: JSON.stringify(command === 'build' ? BUILD_ID_PLACEHOLDER : null),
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
