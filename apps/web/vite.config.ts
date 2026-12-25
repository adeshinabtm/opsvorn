import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { thirdPartyNotices } from './notices';

const root = path.dirname(fileURLToPath(import.meta.url));
const target = process.env.OPSVORN_API_URL ?? 'http://localhost:3000';

export default defineConfig({
  base: '/',
  plugins: [react(), tailwindcss(), thirdPartyNotices()],
  resolve: {
    alias: { '@shared': path.resolve(root, '../server/src/shared') },
  },
  server: {
    // Do not set changeOrigin: the API's CSRF check requires the Host header to match the browser Origin.
    proxy: {
      '/api': { target },
      '/v2': { target },
      '/sdk': { target },
      '/install': { target },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        // The framework every page needs, in its own chunk: it changes far less often than the app, so browsers keep it cached across deploys.
        manualChunks: (id) => (/[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|@tanstack[\\/](query-core|react-query))[\\/]/.test(id) ? 'framework' : undefined),
      },
    },
  },
});
