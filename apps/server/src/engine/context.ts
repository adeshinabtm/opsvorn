import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Config } from '../config';
import type { DB } from '../db/client';
import { settings } from '../db/schema';
import type { Bus, KeyedMutex, Logger } from '../lib/util';
import type { RunnerQueue } from '../runner/queue';
import type { MaintenanceCache } from './maintenance';

export interface Metrics {
  checks: Map<string, number>;
  notificationsSent: number;
  notificationsFailed: number;
}

export interface Ctx {
  config: Config;
  db: DB;
  dbKind: 'postgres' | 'pglite';
  bus: Bus;
  log: Logger;
  secret: string;
  mutex: KeyedMutex;
  artifacts: ArtifactStore;
  maintenance: MaintenanceCache;
  runners: RunnerQueue;
  metrics: Metrics;
  /** Hooks wired up by the engine so API handlers can nudge background loops. */
  wake: { dispatcher(): void; scheduler(): void };
  isLeader(): boolean;
}

const ARTIFACT_RE = /^[\w-]+\.(jpg|png)$/;

export class ArtifactStore {
  private memory = new Map<string, Buffer>();

  constructor(private dir: string | null) {}

  async save(base64: string, ext: 'jpg' | 'png' = 'jpg'): Promise<string> {
    const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${ext}`;
    const buf = Buffer.from(base64, 'base64');
    if (!this.dir) {
      this.memory.set(name, buf);
      if (this.memory.size > 200) this.memory.delete(this.memory.keys().next().value!);
      return name;
    }
    await fs.mkdir(this.dir, { recursive: true });
    await fs.writeFile(path.join(this.dir, name), buf);
    return name;
  }

  async read(name: string): Promise<Buffer | null> {
    if (!ARTIFACT_RE.test(name)) return null;
    if (!this.dir) return this.memory.get(name) ?? null;
    return fs.readFile(path.join(this.dir, name)).catch(() => null);
  }

  async cleanup(olderThan: Date): Promise<number> {
    if (!this.dir) return 0;
    const files = await fs.readdir(this.dir).catch(() => [] as string[]);
    let removed = 0;
    for (const f of files) {
      const ts = Number(f.split('-')[0]);
      if (ARTIFACT_RE.test(f) && ts && ts < olderThan.getTime()) {
        await fs.unlink(path.join(this.dir, f)).catch(() => undefined);
        removed++;
      }
    }
    return removed;
  }
}

export async function getSetting<T>(db: Pick<DB, 'select'>, key: string, fallback: T): Promise<T> {
  const [row] = await db.select().from(settings).where(eq(settings.key, key));
  return row ? (row.value as T) : fallback;
}

export async function setSetting(db: DB, key: string, value: unknown): Promise<void> {
  await db.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
}

export interface SmtpSettings {
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
  from?: string;
  /** Opsvorn's own server for hosted organizations. Its address and password never leave the process. */
  builtIn?: boolean;
}

export interface TwilioSettings {
  accountSid?: string;
  authToken?: string;
  fromNumber?: string;
}

export interface GeneralSettings {
  orgName?: string;
}

export interface SystemSettings {
  smtp: SmtpSettings;
  twilio: TwilioSettings;
  general: GeneralSettings;
}

let settingsCache: { at: number; value: SystemSettings } | null = null;
let builtInSmtp: SmtpSettings | null = null;

/** The mail server of workspaces that haven't connected their own (see notify/mail.ts). */
export function setBuiltInSmtp(smtp: SmtpSettings | null) {
  builtInSmtp = smtp && { ...smtp, builtIn: true };
  settingsCache = null;
}

export async function loadSystemSettings(db: Pick<DB, 'select'>, fresh = false): Promise<SystemSettings> {
  if (!fresh && settingsCache && Date.now() - settingsCache.at < 10_000) return settingsCache.value;
  const smtp = await getSetting<SmtpSettings>(db, 'smtp', {});
  const value: SystemSettings = {
    smtp: smtp.host ? smtp : (builtInSmtp ?? smtp),
    twilio: await getSetting<TwilioSettings>(db, 'twilio', {}),
    general: await getSetting<GeneralSettings>(db, 'general', {}),
  };
  settingsCache = { at: Date.now(), value };
  return value;
}

export function invalidateSettingsCache() {
  settingsCache = null;
}
