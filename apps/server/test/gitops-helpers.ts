// Shared fixtures for the config-as-code tests.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Json = Record<string, any>;

export const EXAMPLES = fileURLToPath(new URL('../../../examples/opsvorn-config', import.meta.url));
export const CLI = fileURLToPath(new URL('../../../tools/opsvornctl/opsvornctl.mjs', import.meta.url));
export const CLI_SCHEMA = fileURLToPath(new URL('../../../tools/opsvornctl/schema.json', import.meta.url));
/** Scratch space inside the package (never the system temp directory). */
const SCRATCH = fileURLToPath(new URL('../.gitops-test-tmp', import.meta.url));

export function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** The example repository as `{ path, content }` files, the shape the plan API takes. */
export const exampleFiles = () =>
  walk(EXAMPLES)
    .filter((p) => /\.ya?ml$/.test(p))
    .sort()
    .map((p) => ({ path: relative(EXAMPLES, p), content: readFileSync(p, 'utf8') }));

export const EXAMPLE_COUNTS = {
  User: 2,
  Schedule: 1,
  EscalationPolicy: 1,
  NotificationChannel: 1,
  Service: 1,
  Monitor: 5,
  SLO: 1,
  MaintenanceWindow: 1,
  StatusPage: 1,
  Dashboard: 1,
  LogPipeline: 1,
};
export const EXAMPLE_TOTAL = Object.values(EXAMPLE_COUNTS).reduce((a, b) => a + b, 0);

/** A fresh scratch directory; call the returned function to remove it. */
export function scratchDir(prefix: string): { dir: string; cleanup: () => void } {
  mkdirSync(SCRATCH, { recursive: true });
  const dir = mkdtempSync(join(SCRATCH, `${prefix}-`));
  return {
    dir,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      try {
        if (!readdirSync(SCRATCH).length) rmSync(SCRATCH, { recursive: true, force: true });
      } catch {
        // Another test file may be using it.
      }
    },
  };
}
