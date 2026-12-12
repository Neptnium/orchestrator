import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';

const workerFile = fileURLToPath(new URL('./push-worker.ts', import.meta.url));

/**
 * Make the worker available at a stable root URL so its scope covers all routes.
 *
 * @returns Vite build entry and equivalent dev route for the push worker.
 */
export function notificationsWorkerPlugin(): Plugin {
  return {
    name: 'notifications-worker',
    config: () => ({
      build: {
        rolldownOptions: {
          input: {
            app: fileURLToPath(new URL('../../../index.html', import.meta.url)),
            'push-worker': workerFile,
          },
          output: {
            entryFileNames: (entry) =>
              entry.facadeModuleId === workerFile ? 'push-worker.js' : 'assets/[name]-[hash].js',
          },
        },
      },
    }),
    configureServer(server) {
      server.middlewares.use((request, _response, next) => {
        if (request.url === '/push-worker.js')
          request.url = '/src/features/notifications/push-worker.ts';
        next();
      });
    },
  };
}
