import { defineConfig } from 'vite';
import { thirdPartyNotices } from './notices';

// A single downloadable Node entry, sharing the private runner's host collector.
export default defineConfig({
  publicDir: false,
  plugins: [thirdPartyNotices({ inline: true })],
  build: {
    target: 'node20',
    ssr: '../server/src/agent/main.ts',
    outDir: '../server/dist/agent',
    emptyOutDir: true,
    rollupOptions: { output: { format: 'es', entryFileNames: 'opsvorn-agent.mjs', inlineDynamicImports: true } },
  },
});
