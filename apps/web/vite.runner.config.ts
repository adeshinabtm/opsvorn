import { defineConfig } from 'vite';
import { thirdPartyNotices } from './notices';

// The private location runner as one Node file. The server packs it with its worker scripts and
// playwright-core into GET /install/opsvorn-runner.tgz (see apps/server/src/install/files.ts).
export default defineConfig({
  publicDir: false,
  plugins: [thirdPartyNotices({ inline: true })],
  build: {
    target: 'node20',
    ssr: '../server/src/runner/agent.ts',
    outDir: '../server/dist/runner',
    emptyOutDir: true,
    minify: 'esbuild',
    rollupOptions: {
      external: ['playwright-core'],
      output: {
        format: 'es',
        entryFileNames: 'opsvorn-runner.mjs',
        inlineDynamicImports: true,
        // Keep Chromium inside the runner's folder, so it doesn't matter which user installed it.
        banner: "process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0';",
      },
    },
  },
  ssr: { noExternal: true, external: ['playwright-core'] },
});
