// Column types for JSON that holds credentials: notification channels, contact methods, monitors and settings.
// With OPSVORN_SECRET set they are encrypted on the way into the database and opened on the way out, so the rest
// of the code never sees the difference. Without it the generated secret lives in the same database, where
// encrypting would protect nothing, and values stay as they are.
import { customType } from 'drizzle-orm/pg-core';
import { redactProtocolSecrets } from '../checks/secrets';
import { redactTestConfig } from '../telemetry/synthetics/secrets';
import { decrypt, encrypt } from './sealing';

const PREFIX = 'enc:s1:';
const PURPOSE = 'stored';
/** Marks an object with sealed values inside, so that reading one without any costs nothing. */
const MARK = '$sealed';
const MASK = '\u0000sealed\u0000';
const SECRET_SETTING = /pass|secret|token|credential|authorization|webhook|key$/i;
const SECRET_HEADER = /authorization|cookie|token|secret|key|password/i;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

let secret: string | null = null;

/** Turns encryption on for this process. */
export const encryptStoredSecrets = (value: string | null): void => void (secret = value);

const sealText = (text: string): string => PREFIX + encrypt(secret!, PURPOSE, text).toString('base64url');

/** '' for a value whose secret is gone; starting without it is refused unless the operator asks for that. */
function openText(stored: string): string {
  try {
    return decrypt(secret ?? '', PURPOSE, Buffer.from(stored.slice(PREFIX.length), 'base64url'));
  } catch {
    return '';
  }
}

function openDeep(v: unknown): unknown {
  if (typeof v === 'string') return v.startsWith(PREFIX) ? openText(v) : v;
  if (Array.isArray(v)) return v.map(openDeep);
  if (!isObj(v)) return v;
  const out: Obj = {};
  for (const [key, value] of Object.entries(v)) if (key !== MARK) out[key] = openDeep(value);
  return out;
}

/** Whatever was sealed below, opened. */
export function openStored(v: unknown): unknown {
  if (!isObj(v) || !(MARK in v)) return v;
  if (typeof v[MARK] !== 'string') return openDeep(v);
  const { [MARK]: sealed, ...plain } = v;
  const text = openText(sealed as string);
  return text ? { ...plain, ...JSON.parse(text) } : plain;
}

/** Channels and contact methods as one sealed value: every field is a URL, a token or an address. Texts find people by `phone`. */
export function sealWhole(v: unknown): unknown {
  if (!secret || !isObj(v) || !Object.keys(v).length) return v;
  const { phone, ...rest } = v;
  return { ...(phone === undefined ? {} : { phone }), [MARK]: sealText(JSON.stringify(rest)) };
}

/** Settings: only the fields named like a credential, so the others stay readable in SQL. */
export function sealSettings(v: unknown): unknown {
  if (!secret || !isObj(v)) return v;
  let found = false;
  const walk = (value: unknown, sensitive: boolean): unknown => {
    if (typeof value === 'string') {
      if (!sensitive || !value) return value;
      found = true;
      return sealText(value);
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, sensitive));
    if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, sensitive || SECRET_SETTING.test(key))]));
    return value;
  };
  const out = walk(v, false) as Obj;
  return found ? { ...out, [MARK]: true } : v;
}

/** Hides everything in a monitor configuration that is hidden from people who may only look. */
function hidden(config: Obj): Obj {
  const c = structuredClone(config) as Record<string, any>;
  const headers = (h: Obj) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET_HEADER.test(k) ? MASK : v]));
  if (isObj(c.basicAuth) && c.basicAuth.password) c.basicAuth.password = MASK;
  if (isObj(c.headers)) c.headers = headers(c.headers);
  if (Array.isArray(c.steps)) for (const s of c.steps) if (isObj(s) && isObj(s.headers)) s.headers = headers(s.headers);
  if (isObj(c.variables)) c.variables = Object.fromEntries(Object.keys(c.variables).map((k) => [k, MASK]));
  redactProtocolSecrets(c, MASK);
  return redactTestConfig(c, 'all');
}

/** Monitor configurations: only the credentials, because searches look inside for addresses. */
export function sealMonitorConfig(v: unknown): unknown {
  if (!secret || !isObj(v)) return v;
  let found = false;
  const walk = (value: unknown, masked: unknown): unknown => {
    if (typeof value === 'string') {
      if (!value || masked === value) return value;
      found = true;
      return sealText(value);
    }
    if (Array.isArray(value)) return value.map((item, i) => walk(item, Array.isArray(masked) ? masked[i] : masked));
    if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, isObj(masked) ? masked[key] : masked)]));
    return value;
  };
  const out = walk(v, hidden(v)) as Obj;
  return found ? { ...out, [MARK]: true } : v;
}

const parsed = (v: unknown): unknown => {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

const column = (seal: (v: unknown) => unknown) =>
  customType<{ data: unknown; driverData: string }>({
    dataType: () => 'jsonb',
    toDriver: (v) => JSON.stringify(seal(v)),
    fromDriver: (v) => openStored(parsed(v)),
  });

export const deliveryConfig = column(sealWhole);
export const monitorConfig = column(sealMonitorConfig);
export const settingValue = column(sealSettings);
