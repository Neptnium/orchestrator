import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { shellExtensions } from './app/registry';
import './index.css';
import { queryClient, router } from './router';
import { ShellExtensionsContext } from './shell/extensions';

const container = document.getElementById('root');
if (container === null) throw new Error('Missing #root element');

createRoot(container).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ShellExtensionsContext value={shellExtensions}>
        <RouterProvider router={router} />
      </ShellExtensionsContext>
    </QueryClientProvider>
  </StrictMode>,
);
