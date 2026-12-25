import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { DB } from '../db/client';
import { channels, contactMethods, monitors, settings } from '../db/schema';
import { getSetting, setSetting } from '../engine/context';
import type { Config } from '../config';
import { derivedKey } from './crypto';
import { acceptOlderSecret } from './sealing';
import { encryptStoredSecrets, sealMonitorConfig, sealSettings } from './stored-secrets';
import type { Logger } from './util';

const fingerprint = (secret: string): string => derivedKey(secret, 'fingerprint').toString('hex').slice(0, 16);

type Saved = string | { secret: string } | null;
const readSaved = async (db: DB): Promise<string | null> => {
  const saved = await getSetting<Saved>(db, 'instance_secret', null);
  return (typeof saved === 'string' ? saved : saved?.secret) || null;
};

async function generate(db: DB): Promise<string> {
  await setSetting(db, 'instance_secret', crypto.randomBytes(32).toString('base64url'));
  // Re-read so concurrent first starts against one Postgres converge on the same value.
  return (await readSaved(db))!;
}

/** Writes back what was saved before encryption was on. */
async function encryptExisting(db: DB): Promise<void> {
  for (const c of await db.select({ id: channels.id, config: channels.config }).from(channels)) {
    await db.update(channels).set({ config: c.config }).where(eq(channels.id, c.id));
  }
  for (const c of await db.select({ id: contactMethods.id, config: contactMethods.config }).from(contactMethods)) {
    await db.update(contactMethods).set({ config: c.config }).where(eq(contactMethods.id, c.id));
  }
  for (const m of await db.select({ id: monitors.id, config: monitors.config }).from(monitors)) {
    if (sealMonitorConfig(m.config) !== m.config) await db.update(monitors).set({ config: m.config }).where(eq(monitors.id, m.id));
  }
  for (const s of await db.select().from(settings)) {
    if (sealSettings(s.value) !== s.value) await db.update(settings).set({ value: s.value }).where(eq(settings.key, s.key));
  }
}

/**
 * The secret behind signed links and encrypted credentials: OPSVORN_SECRET, or one generated on the first start.
 * Refuses a database whose credentials were encrypted with a secret nobody gave, before anything is overwritten.
 */
export async function openInstanceSecret(db: DB, config: Pick<Config, 'secret' | 'previousSecrets' | 'secretLost'>, log: Logger): Promise<string> {
  // Older secrets first: they may be what opens the generated one.
  config.previousSecrets.forEach(acceptOlderSecret);
  encryptStoredSecrets(config.secret ?? null);
  const saved = await readSaved(db);
  if (saved) acceptOlderSecret(saved);

  const used = await getSetting<string[]>(db, 'secret_fingerprints', []);
  const known = new Set([config.secret, ...config.previousSecrets, saved].flatMap((s) => (s ? [fingerprint(s)] : [])));
  const missing = used.filter((f) => !known.has(f));
  if (missing.length && !config.secretLost) {
    throw new Error(
      `This database holds credentials encrypted with ${config.secret ? 'a different OPSVORN_SECRET' : 'an OPSVORN_SECRET that is not set'}. ` +
        'Start Opsvorn with that value, or keep it in OPSVORN_PREVIOUS_SECRET next to a new OPSVORN_SECRET. ' +
        'If it is lost, set OPSVORN_SECRET_LOST=true once and enter the saved passwords, tokens and keys again.',
    );
  }

  const secret = config.secret ?? saved ?? (await generate(db));
  const current = fingerprint(secret);
  if (config.secret && !used.includes(current)) {
    // The generated secret opens whatever was sealed before; it must not lie next to it.
    if (saved) await setSetting(db, 'instance_secret', { secret: saved });
    await encryptExisting(db);
    log.info('saved credentials are encrypted with OPSVORN_SECRET');
  }
  const next = used.filter((f) => !missing.includes(f));
  if (config.secret && !next.includes(current)) next.push(current);
  if (next.join() !== used.join()) await setSetting(db, 'secret_fingerprints', next);
  return secret;
}
