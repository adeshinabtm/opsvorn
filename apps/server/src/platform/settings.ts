// Organization-wide identity settings stored in the settings table: security policy (2FA, SSO
// enforcement, session lifetime, allowed email domains), SCIM provisioning and audit retention.
import type { DB } from '../db/client';
import { getSetting, setSetting } from '../engine/context';
import { DEFAULT_SECURITY_POLICY, type SecurityPolicy } from '../shared/platform';
import type { Role } from '../shared/types';

export interface ScimSettings {
  /** Role given to members created by the identity provider. */
  defaultRole: Exclude<Role, 'owner'>;
  /** What a SCIM DELETE does: deactivate (keep history, default) or delete the member. */
  deprovision: 'deactivate' | 'delete';
}

export interface AuditSettings {
  /** Audit events older than this are deleted (the engine never keeps more than 365 days). */
  retentionDays: number;
}

export const DEFAULT_SCIM_SETTINGS: ScimSettings = { defaultRole: 'responder', deprovision: 'deactivate' };
export const DEFAULT_AUDIT_SETTINGS: AuditSettings = { retentionDays: 365 };
export const MAX_AUDIT_RETENTION_DAYS = 365;

interface Cached {
  at: number;
  policy: SecurityPolicy;
}

// Keyed by database so several instances in one process (tests) never share a policy.
const cache = new WeakMap<object, Cached>();
const TTL_MS = 5_000;

export async function loadSecurityPolicy(db: DB, fresh = false): Promise<SecurityPolicy> {
  const hit = cache.get(db);
  if (!fresh && hit && Date.now() - hit.at < TTL_MS) return hit.policy;
  const stored = await getSetting<Partial<SecurityPolicy>>(db, 'security', {});
  const policy: SecurityPolicy = { ...DEFAULT_SECURITY_POLICY, ...stored };
  cache.set(db, { at: Date.now(), policy });
  return policy;
}

export async function saveSecurityPolicy(db: DB, policy: SecurityPolicy): Promise<void> {
  await setSetting(db, 'security', policy);
  cache.set(db, { at: Date.now(), policy });
}

export async function loadScimSettings(db: DB): Promise<ScimSettings> {
  return { ...DEFAULT_SCIM_SETTINGS, ...(await getSetting<Partial<ScimSettings>>(db, 'scim', {})) };
}

export async function saveScimSettings(db: DB, value: ScimSettings): Promise<void> {
  await setSetting(db, 'scim', value);
}

export async function loadAuditSettings(db: DB): Promise<AuditSettings> {
  const value = { ...DEFAULT_AUDIT_SETTINGS, ...(await getSetting<Partial<AuditSettings>>(db, 'audit', {})) };
  value.retentionDays = Math.min(MAX_AUDIT_RETENTION_DAYS, Math.max(7, Math.trunc(value.retentionDays) || MAX_AUDIT_RETENTION_DAYS));
  return value;
}

export async function saveAuditSettings(db: DB, value: AuditSettings): Promise<void> {
  await setSetting(db, 'audit', value);
}
