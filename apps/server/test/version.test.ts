import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { VERSION } from '../src/version';

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

/** Every place that states the version of a release, with the pattern that captures it. */
const PLACES: [path: string, version: RegExp][] = [
  ['package.json', /"version": "([^"]+)"/],
  ['apps/server/package.json', /"version": "([^"]+)"/],
  ['apps/web/package.json', /"version": "([^"]+)"/],
  ['tools/opsvornctl/opsvornctl.mjs', /export const VERSION = '([^']+)'/],
  ['deploy/helm/opsvorn/Chart.yaml', /^version: (\S+)$/m],
  ['deploy/helm/opsvorn/Chart.yaml', /^appVersion: "([^"]+)"$/m],
  ['deploy/helm/opsvorn-k8s/Chart.yaml', /^version: (\S+)$/m],
  ['docker-compose.yml', /OPSVORN_VERSION=(\d+\.\d+\.\d+)/],
  ['docs/self-hosting.md', /OPSVORN_VERSION=(\d+\.\d+\.\d+)/],
  ['CHANGELOG.md', /^## (\d+\.\d+\.\d+)$/m],
];

it('states one version everywhere', () => {
  expect(PLACES.map(([path, version]) => [path, version.exec(read(path))?.[1]])).toEqual(PLACES.map(([path]) => [path, VERSION]));
});
