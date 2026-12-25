import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { createServer, defineConfig } from 'vite';
import { project } from '../server/src/shared/project';
import { thirdPartyNotices } from './notices';

const out = 'site/dist';
const alias = { '@shared': fileURLToPath(new URL('../server/src/shared', import.meta.url)) };
// Rules for the static host: addresses from earlier versions of the website, and the demo, which routes in the browser.
const host = {
  cleanUrls: true,
  redirects: [
    { source: '/welcome', destination: '/', permanent: true },
    { source: '/pricing', destination: '/open-source', permanent: true },
    { source: '/docs/incident-demo', destination: '/docs/demo-tour', permanent: true },
    { source: '/docs/pricing', destination: '/docs/self-hosting', permanent: true },
    { source: '/docs/workspace', destination: '/docs/team', permanent: true },
    // A short address for the install command.
    { source: '/docker-compose.yml', destination: `${project.releases}/latest/download/docker-compose.yml`, permanent: false },
  ],
  rewrites: [{ source: '/demo/:path*', destination: '/demo' }],
};
const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

// Publish only the website and its public images, never the app, the service worker or the server.
export default defineConfig({
  publicDir: false,
  resolve: { alias },
  build: { outDir: out, emptyOutDir: true },
  plugins: [
    react(),
    thirdPartyNotices(),
    tailwindcss(),
    {
      name: 'opsvorn-public-pages',
      transformIndexHtml: {
        order: 'pre',
        handler: (html) => html.replace('/src/main.tsx', '/src/site.tsx').replace(/<link rel="manifest"[^>]*>/, ''),
      },
      async writeBundle() {
        // A server that hosts organizations answers this address itself.
        writeFileSync(join(out, 'hosting.json'), JSON.stringify({ mode: 'site', origin: project.site }));
        for (const file of ['favicon.svg', 'opsvorn-mark.svg', 'opsvorn-light.svg', 'opsvorn-dark.svg', 'icons/apple-touch-icon.png']) {
          mkdirSync(dirname(join(out, file)), { recursive: true });
          copyFileSync(join('public', file), join(out, file));
        }
        for (const folder of ['illustrations', 'shots']) if (existsSync(join('site', folder))) cpSync(join('site', folder), join(out, folder), { recursive: true });
        if (existsSync('site/social.png')) copyFileSync('site/social.png', join(out, 'social.png'));
        if (existsSync('demo/dist')) cpSync('demo/dist', join(out, 'demo'), { recursive: true });

        const vite = await createServer({ configFile: false, resolve: { alias }, server: { middlewareMode: true, ws: false }, optimizeDeps: { noDiscovery: true }, appType: 'custom', logLevel: 'error' });
        const { default: Site } = await vite.ssrLoadModule('/src/pages/site/Site.tsx') as typeof import('./src/pages/site/Site');
        const { pages } = await vite.ssrLoadModule('/src/pages/site/content.ts') as typeof import('./src/pages/site/content');
        const template = readFileSync(join(out, 'index.html'), 'utf8').replace(/\s*<meta name="description"[^>]*>/, '');
        const hidden = ['/login', '/signup', '/pricing', '/404'];
        const missing = { title: 'Page not found', description: 'This address doesn’t lead anywhere.' };
        for (const [path, { title, description }] of [...Object.entries(pages), ['/404', missing] as const]) {
          const address = project.site + (path === '/pricing' ? '/open-source' : path);
          const name = path === '/' ? `Opsvorn · ${title}` : `${title} · Opsvorn`;
          const head = [
            `<title>${escape(name)}</title>`,
            `<meta name="description" content="${escape(description)}">`,
            `<link rel="canonical" href="${address}">`,
            `<meta property="og:type" content="${path.startsWith('/blog/') ? 'article' : 'website'}">`,
            `<meta property="og:site_name" content="Opsvorn">`,
            `<meta property="og:title" content="${escape(title)}">`,
            `<meta property="og:description" content="${escape(description)}">`,
            `<meta property="og:url" content="${address}">`,
            `<meta property="og:image" content="${project.site}/social.png">`,
            '<meta name="twitter:card" content="summary_large_image">',
            ...(hidden.includes(path) ? ['<meta name="robots" content="noindex">'] : []),
          ].join('\n    ');
          const body = renderToString(createElement(StaticRouter, { location: path }, createElement(Site)));
          const html = template.replace('<title>Opsvorn</title>', () => head).replace('<div id="root"></div>', () => `<div id="root">${body}</div>`);
          const file = path === '/404' ? join(out, '404.html') : join(out, path, 'index.html');
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, html);
        }
        await vite.close();
        const listed = Object.keys(pages).filter((path) => !hidden.includes(path)).map((path) => `<url><loc>${project.site}${path}</loc></url>`);
        writeFileSync(join(out, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${listed.join('\n')}\n</urlset>\n`);
        writeFileSync(join(out, 'vercel.json'), JSON.stringify(host, null, 2));
        writeFileSync(join(out, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${project.site}/sitemap.xml\n`);
      },
    },
  ],
});
