import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = new URL('../../../', import.meta.url);
const read = (file: string) => readFileSync(fileURLToPath(new URL(file, root)), 'utf8');

function versions(lock: { packages: Record<string, unknown> }, name: string): string[] {
  const prefix = `${name}@`;
  return Object.keys(lock.packages).filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

function compare(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

describe('repository dependency policy', () => {
  const lock = parse(read('pnpm-lock.yaml')) as { packages: Record<string, unknown> };

  it('does not resolve esbuild versions that expose the development server to cross-origin requests', () => {
    const found = versions(lock, 'esbuild');
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((version) => compare(version, '0.25.0') < 0)).toEqual([]);
  });

  it('does not resolve minimatch versions with the glob CPU-denial advisory', () => {
    const found = versions(lock, 'minimatch');
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((version) => compare(version, '11.0.0') >= 0 && compare(version, '11.0.25') < 0)).toEqual([]);
  });
});
