import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app';

const webDist = fs.mkdtempSync(path.join(os.tmpdir(), 'opsvorn-spa-'));
let opsvorn: Opsvorn;

beforeAll(async () => {
  fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  fs.mkdirSync(path.join(webDist, 'assets'));
  fs.writeFileSync(path.join(webDist, 'assets', 'app.js'), 'console.log(1)');
  opsvorn = await createOpsvorn({ dataDir: ':memory:', baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'error', webDist });
});

afterAll(async () => {
  await opsvorn?.close();
  fs.rmSync(webDist, { recursive: true, force: true });
});

const get = (url: string) => opsvorn.app.inject({ method: 'GET', url });

describe('SPA fallback', () => {
  it('serves index.html for client routes, including ones with dots', async () => {
    for (const url of ['/monitors', '/security/entities/10.0.0.1', '/metrics/system.cpu.user', '/infrastructure/hosts/web-1.example.com?tab=logs']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.headers['content-type'], url).toContain('text/html');
    }
  });

  it('serves real files and 404s for missing files and API paths', async () => {
    expect((await get('/assets/app.js')).statusCode).toBe(200);
    for (const url of ['/assets/missing.js', '/favicon.ico', '/robots.txt', '/fonts/inter.woff2', '/api/v1/nope', '/api/v1/nope.example.com']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.json(), url).toEqual({ error: 'Not found' });
    }
  });
});
