import type { DB } from '../../db/client';
import { getSetting, setSetting } from '../../engine/context';
import { normalizeCertSettings, type CertSettings } from '../../shared/certs';
import { splitPemBundle } from './scanner';

export const CERT_SETTINGS_KEY = 'certs.settings';

export async function loadCertSettings(db: DB): Promise<CertSettings> {
  return normalizeCertSettings(await getSetting<unknown>(db, CERT_SETTINGS_KEY, {}));
}

/** Merges a partial update into the stored settings and returns the normalized result. */
export async function saveCertSettings(db: DB, patch: Partial<CertSettings>): Promise<CertSettings> {
  const current = await loadCertSettings(db);
  const next = normalizeCertSettings({ ...current, ...patch });
  await setSetting(db, CERT_SETTINGS_KEY, next);
  return next;
}

/** Internal CA certificates configured in settings, one PEM per certificate. */
export function extraCaList(settings: CertSettings): string[] {
  return settings.extraCaPem.trim() ? splitPemBundle(settings.extraCaPem) : [];
}
