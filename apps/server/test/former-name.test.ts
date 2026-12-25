import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsvorn, type Opsvorn } from '../src/app.js';
import { adoptFormerSettings, currentKey, currentKeys, renameFormerHeaders } from '../src/lib/former-name.js';

// Installations that ran the product as Vigil keep their settings, clients, documents and database.

const drizzle = (file: string) => readFileSync(new URL(`../drizzle/${file}`, import.meta.url), 'utf8');

describe('settings', () => {
  it('fills in what is missing and never overrides a current setting', () => {
    const env: NodeJS.ProcessEnv = { VIGIL_BASE_URL: 'https://old.test', VIGIL_LOG_LEVEL: 'debug', OPSVORN_LOG_LEVEL: 'warn', VIGIL_DATA_DIR: '/old', OPSVORN_DATA_DIR: '', VIGIL_EMPTY: '' };
    adoptFormerSettings(env);
    expect(env.OPSVORN_BASE_URL).toBe('https://old.test');
    expect(env.OPSVORN_LOG_LEVEL).toBe('warn');
    expect(env.OPSVORN_DATA_DIR).toBe('/old');
    expect('OPSVORN_EMPTY' in env).toBe(false);
  });
});

describe('documents', () => {
  it('reads former versions and annotations under their current key', () => {
    expect(currentKey('vigil.dev/v1')).toBe('opsvorn.com/v1');
    expect(currentKey('gitops.vigil.dev/prune')).toBe('gitops.opsvorn.com/prune');
    expect(currentKey('notvigil.dev/v1')).toBe('notvigil.dev/v1');
    expect(currentKeys({ 'vigil.dev/team': 'old', 'opsvorn.com/team': 'new', 'vigil.dev/tier': '1' })).toEqual({ 'opsvorn.com/team': 'new', 'opsvorn.com/tier': '1' });
  });
});

describe('request headers', () => {
  let opsvorn: Opsvorn;
  beforeAll(async () => {
    opsvorn = await createOpsvorn({ dataDir: ':memory:', engine: false, logLevel: 'silent' });
  });
  afterAll(() => opsvorn.close());

  it('renames former headers, keeps the current value and drops the internal one', () => {
    const headers: Record<string, unknown> = { 'x-vigil-key': 'old', 'x-opsvorn-key': 'new', 'x-vigil-service': 'web', 'x-vigil-provision': 'forged' };
    renameFormerHeaders(headers);
    expect(headers).toEqual({ 'x-opsvorn-key': 'new', 'x-opsvorn-service': 'web' });
  });

  it('accepts an ingest key sent in the former header', async () => {
    const owner = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/auth/setup', payload: { name: 'Ada', email: 'ada@acme.test', password: 'owner-password', orgName: 'Acme' } });
    const cookie = String(owner.headers['set-cookie']).split(';')[0]!;
    const made = await opsvorn.app.inject({ method: 'POST', url: '/api/v1/ingest-keys', headers: { cookie }, payload: { name: 'old client' } });
    const send = (headers: Record<string, string>) => opsvorn.app.inject({ method: 'POST', url: '/v1/logs', headers, payload: { resourceLogs: [] } });
    expect((await send({ 'x-vigil-key': made.json().token })).statusCode).toBe(200);
    expect((await send({ 'x-vigil-key': 'vgi_wrong' })).statusCode).toBe(401);
  });
});

describe('migration 0005', () => {
  it('renames stored columns, defaults and definitions and leaves history alone', async () => {
    const db = new PGlite();
    try {
      for (const file of ['0000_init.sql', '0001_telemetry.sql', '0002_private_location_reads.sql', '0003_certificate_locations.sql', '0004_fleet_metric_counts.sql']) await db.exec(drizzle(file));
      const definition = { steps: [{ action: 'vigil.alert.ack', title: 'Tell vigil', input: { source: 'vigil', url: 'https://vigil.example.com' } }] };
      const id = '00000000-0000-4000-8000-000000000001';
      await db.query(`INSERT INTO workflows (id, name, trigger_type, definition) VALUES ($1, 'Acknowledge', 'manual', $2)`, [id, JSON.stringify(definition)]);
      await db.query(`INSERT INTO dashboards (id, title, widgets) VALUES ($1, 'Spend', $2)`, [id, JSON.stringify([{ type: 'cost', groupBy: 'vigil_service', title: 'By vigil_service' }])]);
      await db.query(`INSERT INTO hosts (name, sources) VALUES ('web-1', ARRAY['logs', 'vigil-agent'])`);
      await db.query(`INSERT INTO settings (key, value) VALUES ('cost', '{"vigilPrices":{"logs":1},"vigilInfraFilter":{},"note":"vigil"}')`);

      await db.exec(drizzle('0005_opsvorn_names.sql'));

      const [workflow] = (await db.query<{ definition: unknown }>(`SELECT definition FROM workflows`)).rows;
      expect(workflow!.definition).toEqual({ steps: [{ action: 'opsvorn.alert.ack', title: 'Tell vigil', input: { source: 'opsvorn', url: 'https://vigil.example.com' } }] });
      const [board] = (await db.query<{ widgets: unknown }>(`SELECT widgets FROM dashboards`)).rows;
      expect(board!.widgets).toEqual([{ type: 'cost', groupBy: 'opsvorn_service', title: 'By vigil_service' }]);
      const [host] = (await db.query<{ sources: string[] }>(`SELECT sources FROM hosts`)).rows;
      expect(host!.sources).toEqual(['logs', 'opsvorn-agent']);
      const [setting] = (await db.query<{ value: unknown }>(`SELECT value FROM settings WHERE key = 'cost'`)).rows;
      expect(setting!.value).toEqual({ opsvornPrices: { logs: 1 }, opsvornInfraFilter: {}, note: 'vigil' });
      const left = await db.query(`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND (column_name LIKE '%vigil%' OR column_default ILIKE '%vigil%')`);
      expect(left.rows).toEqual([]);
    } finally {
      await db.close();
    }
  });
});
