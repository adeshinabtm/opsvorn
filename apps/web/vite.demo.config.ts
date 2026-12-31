import { cpSync, copyFileSync } from 'node:fs';
import { defineConfig, mergeConfig } from 'vite';
import { EXAMPLE } from './src/demo/match';
import app from './vite.config';

const out = 'demo/dist';

// The app with recorded answers instead of a server (docs/web-demo.md).
export default mergeConfig(
  app,
  defineConfig({
    base: '/demo/',
    mode: 'demo',
    publicDir: false,
    build: { outDir: out },
    plugins: [
      {
        name: 'opsvorn-demo',
        transformIndexHtml: {
          order: 'pre',
          handler: (html) => html.replace('/src/main.tsx', '/src/demo/main.ts').replace(/<link rel="manifest"[^>]*>/, '').replace('<title>', '<meta name="robots" content="noindex" />\n    <title>'),
        },
        // Commands and addresses name an example server, never the website the demo is on.
        transform(code, id) {
          if (!/\/src\/(?!demo\/).*\.tsx?$/.test(id)) return null;
          return code
            .replace(/\b(window\.)?location\.origin\b/g, JSON.stringify(EXAMPLE))
            .replace(/\bwindow\.location\.hostname\b/g, JSON.stringify(new URL(EXAMPLE).hostname));
        },
        writeBundle: () => {
          cpSync('demo/recording', `${out}/recording`, { recursive: true });
          for (const file of ['opsvorn-mark.svg', 'opsvorn-light.svg', 'opsvorn-dark.svg']) copyFileSync(`public/${file}`, `${out}/${file}`);
        },
      },
    ],
  }),
);
