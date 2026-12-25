import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { ApiError, onUnauthorized } from './lib/api';
import { SESSION_KEY } from './lib/auth';
import type { AuthStatus } from './lib/types';
import { initTheme } from './components/command/theme';
import { ConfirmHost, ToastHost } from './components/overlay';
import './index.css';

initTheme();

const queryClient = new QueryClient({
  queryCache: new QueryCache(),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => {
        if (err instanceof ApiError && ((err.status >= 400 && err.status < 500) || err.status === 501)) return false;
        return count < 2;
      },
    },
    mutations: { retry: false },
  },
});

// A 401 from any API call means the session expired: drop the user so the auth gate redirects to login.
onUnauthorized(() => {
  queryClient.setQueryData<AuthStatus>(SESSION_KEY, (old) => (old && old.user ? { ...old, user: null } : old));
});

// The service worker shows on-call push pages and keeps the app shell for the installed app (PWA).
// Development builds skip it so Vite's module graph is never cached; the demo on the website has no server behind it.
if (import.meta.env.PROD && import.meta.env.MODE !== 'demo' && 'serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  });
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '')}>
        <App />
        <ToastHost />
        <ConfirmHost />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
