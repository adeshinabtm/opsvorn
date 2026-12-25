import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOWNLOAD_NAMES } from '../src/install/files';
import { bootIntake } from './intake-helpers';

const root = fileURLToPath(new URL('../../../', import.meta.url));

describe('downloads for customers', () => {
  let h: Awaited<ReturnType<typeof bootIntake>>;
  let dir: string;
  beforeAll(async () => {
    h = await bootIntake();
    dir = await mkdtemp(path.join(tmpdir(), 'opsvorn-install-'));
  }, 120_000);
  afterAll(async () => {
    await h?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const get = (name: string, headers: Record<string, string> = {}) => h.opsvorn.app.inject({ method: 'GET', url: `/install/${name}`, headers });

  it('serves files without sign-in and answers 304 for a copy that is still current', async () => {
    const res = await get('agent.sh');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('shellscript');
    expect(res.headers['content-disposition']).toBe('attachment; filename="agent.sh"');
    expect(res.body).toBe(await readFile(path.join(root, 'deploy/agent/install.sh'), 'utf8'));
    expect((await get('agent.sh', { 'if-none-match': String(res.headers.etag) })).statusCode).toBe(304);
  });

  it.each(['nope.sh', 'constructor', '..%2F..%2Fpackage.json', '%2Fetc%2Fpasswd', 'agent.sh%00'])('refuses %s', async (name) => {
    expect((await get(name)).statusCode).toBe(404);
  });

  it.each([
    ['github-action.tgz', ['action.yml', 'opsvorn.sh'], 'opsvorn.sh'],
    ['gitops-action.tgz', ['README.md', 'action.yml', 'comment.mjs', 'run.sh', 'workflow.yml'], 'run.sh'],
    ['plugin-tools.tgz', ['opsvorn-plugin.mjs', 'package.json', 'template'], 'opsvorn-plugin.mjs'],
    ['kubernetes-chart.tgz', ['opsvorn-k8s'], null],
    ['gcp-terraform.tgz', ['README.md', 'main.tf', 'outputs.tf', 'variables.tf'], null],
  ])('%s unpacks where the guide expects it', async (name, files, executable) => {
    const res = await get(name);
    expect(res.statusCode).toBe(200);
    const to = await mkdtemp(path.join(dir, 'x-'));
    await writeFile(path.join(to, 'a.tgz'), res.rawPayload);
    execFileSync('tar', ['-xzf', 'a.tgz'], { cwd: to });
    expect(await readdir(to)).toEqual(expect.arrayContaining(files));
    if (executable) expect(execFileSync('ls', ['-l', executable], { cwd: to, encoding: 'utf8' })).toMatch(/^-rwx/);
  });

  it('has every file that guides, templates and docs tell customers to download', async () => {
    const names = new Set<string>();
    for (const folder of ['apps/web/src', 'apps/server/src', 'docs', 'deploy', 'examples', 'tools'])
      for (const file of await readdir(path.join(root, folder), { recursive: true, withFileTypes: true })) {
        const full = path.join(file.parentPath, file.name);
        if (!file.isFile() || full.includes('node_modules')) continue;
        for (const [, name] of (await readFile(full, 'utf8')).matchAll(/\/install\/([a-z0-9-]+\.(?:sh|mjs|tgz|ya?ml|json))/g)) names.add(name!);
      }
    expect(names.size).toBeGreaterThan(10);
    expect([...names].filter((n) => !DOWNLOAD_NAMES.includes(n))).toEqual([]);
  });

  it('tells private locations to use the browser image that belongs to the runner’s Playwright', async () => {
    const guide = await readFile(path.join(root, 'apps/web/src/pages/locations/install.ts'), 'utf8');
    const { dependencies } = JSON.parse(await readFile(path.join(root, 'apps/server/package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(guide).toContain(`mcr.microsoft.com/playwright:v${dependencies['playwright-core']}-`);
  });
});
