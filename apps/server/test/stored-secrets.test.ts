// Credentials at rest: what the database holds with and without OPSVORN_SECRET, and changing or losing it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Opsvorn } from '../src/app';

const dir = mkdtempSync(join(tmpdir(), 'opsvorn-secrets-'));
let current: Opsvorn | null = null;

/** Starts like a new process would: with no secrets remembered from the last one. */
async function start(config: Record<string, unknown> = {}): Promise<Opsvorn> {
  await current?.close();
  current = null;
  vi.resetModules();
  const { createOpsvorn } = await import('../src/app');
  current = await createOpsvorn({ dataDir: dir, baseUrl: 'http://opsvorn.test', engine: false, logLevel: 'silent', ...config });
  return current;
}

const raw = async (o: Opsvorn): Promise<string> =>
  JSON.stringify(
    (await o.ctx.db.execute(sql`select config::text as v from channels union all select config::text from monitors union all select key || value::text from settings`)).rows,
  );

async function read(o: Opsvorn) {
  const { channels, monitors, settings } = await import('../src/db/schema');
  const { openValue } = await import('../src/telemetry/synthetics/secrets');
  const [channel] = await o.ctx.db.select().from(channels);
  const [monitor] = await o.ctx.db.select().from(monitors);
  const rows = await o.ctx.db.select().from(settings);
  const setting = (key: string) => rows.find((r) => r.key === key)?.value as any;
  return { channel: channel!.config, monitor: monitor!.config, smtp: setting('smtp'), variable: openValue(o.ctx.secret, setting('test_variable').sealed) };
}

const CHANNEL = { url: 'https://hooks.example.com/T1/channel-token' };
const MONITOR = {
  url: 'https://api.example.com/health',
  headers: { Authorization: 'Bearer monitor-token', Accept: 'text/plain' },
  basicAuth: { username: 'rita', password: 'monitor-password' },
};
const SMTP = { host: 'mail.example.com', port: 587, user: 'rita', pass: 'smtp-password' };
const PLAIN = ['channel-token', 'monitor-token', 'monitor-password', 'smtp-password'];
const everything = { channel: CHANNEL, monitor: MONITOR, smtp: SMTP, variable: 'variable-value' };

afterAll(async () => {
  await current?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('credentials in the database', () => {
  it('are encrypted once OPSVORN_SECRET is set, and what was saved before stays readable', async () => {
    let o = await start();
    const { channels, monitors, settings } = await import('../src/db/schema');
    const { sealValue } = await import('../src/telemetry/synthetics/secrets');
    await o.ctx.db.insert(channels).values({ name: 'Hook', type: 'webhook', config: CHANNEL });
    await o.ctx.db.insert(monitors).values({ name: 'API', type: 'http', config: MONITOR });
    await o.ctx.db.insert(settings).values([
      { key: 'smtp', value: SMTP },
      { key: 'test_variable', value: { sealed: sealValue(o.ctx.secret, 'variable-value') } },
    ]);
    expect(await read(o)).toEqual(everything);
    for (const word of PLAIN) expect(await raw(o)).toContain(word);
    const generated = o.ctx.secret;

    o = await start({ secret: 'first-secret' });
    expect(await read(o)).toEqual(everything);
    const stored = await raw(o);
    for (const word of [...PLAIN, generated]) expect(stored).not.toContain(word);
    // Searches look inside these.
    for (const word of ['https://api.example.com/health', 'mail.example.com', 'text/plain']) expect(stored).toContain(word);
  });

  it('refuse to start under another secret and say what to do', async () => {
    await expect(start({ secret: 'second-secret' })).rejects.toThrow(/a different OPSVORN_SECRET.*OPSVORN_PREVIOUS_SECRET/s);
    await expect(start()).rejects.toThrow(/an OPSVORN_SECRET that is not set/);
    expect(await read(await start({ secret: 'first-secret' }))).toEqual(everything);
  });

  it('move to a new secret when the old one is given once more', async () => {
    const o = await start({ secret: 'second-secret', previousSecrets: ['first-secret'] });
    expect(await read(o)).toEqual(everything);
    expect(await raw(o)).not.toContain('smtp-password');
  });

  it('are emptied, not fatal, when the secret is lost', async () => {
    const o = await start({ secret: 'third-secret', secretLost: true });
    const { channels, monitors, settings } = await import('../src/db/schema');
    const smtp = (await o.ctx.db.select().from(settings)).find((s) => s.key === 'smtp')!.value;
    expect(smtp).toEqual({ ...SMTP, pass: '' });
    expect((await o.ctx.db.select().from(channels))[0]!.config).toEqual({});
    expect((await o.ctx.db.select().from(monitors))[0]!.config).toMatchObject({ url: MONITOR.url, headers: { Accept: 'text/plain', Authorization: '' } });
    await start({ secret: 'third-secret' });
  });
});
