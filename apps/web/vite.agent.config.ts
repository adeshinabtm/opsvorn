import { defineConfig } from 'vite';

// A single downloadable Node entry, sharing the private runner's host collector.
export default defineConfig({
  publicDir: false,
  build: {
    target: 'node20',
    ssr: '../server/src/agent/main.ts',
    outDir: '../server/dist/agent',
    emptyOutDir: true,
    rollupOptions: { output: { format: 'es', entryFileNames: 'opsvorn-agent.mjs', inlineDynamicImports: true } },
  },
});
