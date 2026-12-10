import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { webManifestPlugin } from './vite-plugins/web-manifest.ts';

/** URL of the API server the dev server proxies `/api` to. */
const API_TARGET = process.env.ORCH_WEB_API_TARGET ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react(), tailwindcss(), webManifestPlugin()],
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
      '/api': { target: API_TARGET, changeOrigin: false },
    },
  },
  preview: {
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: false },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
