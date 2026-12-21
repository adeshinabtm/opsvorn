import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { defineConfig } from 'vite';
import Landing from './src/pages/Landing';
import { pageTitles, posts } from './src/pages/site/content';

const out = 'site/dist';
const origin = 'https://opsvorn.com';

// Publish only the marketing entry and its public images, never the app shell, worker or server.
export default defineConfig({
  publicDir: false,
  build: { outDir: out, emptyOutDir: true },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'opsvorn-public-pages',
      transformIndexHtml: {
        order: 'pre',
        handler: (html) => html.replace('/src/main.tsx', '/src/site.tsx').replace(/<link rel="manifest"[^>]*>/, ''),
      },
      writeBundle() {
        writeFileSync(join(out, 'hosting.json'), JSON.stringify({
          mode: process.env.OPSVORN_ACCOUNTS_READY === 'true' ? 'accounts' : 'preview',
          origin,
        }));
        const images = ['favicon.svg', 'opsvorn-mark.svg', 'opsvorn-light.svg', 'opsvorn-dark.svg', 'icons/apple-touch-icon.png', ...posts.map((post) => post.image)];
        for (const file of images) {
          mkdirSync(dirname(join(out, file)), { recursive: true });
          copyFileSync(join('public', file), join(out, file));
        }
        const shell = readFileSync(join(out, 'index.html'), 'utf8');
        for (const [path, title] of Object.entries(pageTitles)) {
          const body = renderToString(createElement(StaticRouter, { location: path }, createElement(Landing, { access: 'public' })));
          const canonical = path === '/welcome' ? '/' : path;
          const head = `<title>${title} · Opsvorn</title><link rel="canonical" href="${origin}${canonical}">` +
            (path === '/login' || path === '/signup' ? '<meta name="robots" content="noindex">' : '');
          const html = shell.replace('<title>Opsvorn</title>', head).replace('<div id="root"></div>', () => `<div id="root">${body}</div>`);
          const file = join(out, path, 'index.html');
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, html);
        }
      },
    },
  ],
});
