import { defineConfig } from 'vitest/config';

// Every worker boots its own PGlite. Set OPSVORN_TEST_WORKERS (e.g. 2) when several suites share a machine.
const workers = Number(process.env.OPSVORN_TEST_WORKERS);

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // In-memory PGlite boots and migrates per API test file.
    testTimeout: 20_000,
    hookTimeout: 60_000,
    ...(Number.isInteger(workers) && workers > 0 ? { maxWorkers: workers } : {}),
  },
});
