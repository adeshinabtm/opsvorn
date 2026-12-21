// Small helpers shared by the Azure push converters (resource logs, activity log, Application
// Insights, Event Grid, alerts).
import type { LogStatus } from '../../shared/telemetry';
import { isObject } from '../intake/common';

export type Obj = Record<string, unknown>;

/** Non-empty trimmed string (numbers and booleans are stringified), else null. */
export function str(v: unknown): string | null {
  if (typeof v === 'string') {
    const s = v.trim();
    return s ? s : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return String(v);
  return null;
}

/** Finite number from a number or numeric string, else null. */
export function num(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function bool(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0') return false;
  }
  if (typeof v === 'number') return v !== 0;
  return null;
}

/**
 * Case-insensitive field lookup: Azure spells the same field "Level", "level" or "LEVEL"
 * depending on the service and on the export path (Event Hubs vs Log Analytics).
 */
export class Fields {
  private lower: Map<string, unknown> | null = null;

  constructor(readonly obj: Obj) {}

  get(...names: string[]): unknown {
    for (const n of names) {
      const v = this.obj[n];
      if (v !== undefined && v !== null && v !== '') return v;
    }
    if (!this.lower) {
      this.lower = new Map();
      for (const [k, v] of Object.entries(this.obj)) if (!this.lower.has(k.toLowerCase())) this.lower.set(k.toLowerCase(), v);
    }
    for (const n of names) {
      const v = this.lower.get(n.toLowerCase());
      if (v !== undefined && v !== null && v !== '') return v;
    }
    return undefined;
  }

  str(...names: string[]): string | null {
    return str(this.get(...names));
  }

  num(...names: string[]): number | null {
    return num(this.get(...names));
  }

  /** The actual key holding the first of `names` (to drop it from attributes once used). */
  key(...names: string[]): string | null {
    const lower = new Set(names.map((n) => n.toLowerCase()));
    for (const k of Object.keys(this.obj)) if (lower.has(k.toLowerCase())) return k;
    return null;
  }
}

/** Parses a JSON object given as a string (some services stringify `properties`). */
export function objectOf(v: unknown): Obj | null {
  if (isObject(v)) return v;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s.length >= 2 && s[0] === '{' && s[s.length - 1] === '}') {
      try {
        const parsed: unknown = JSON.parse(s);
        if (isObject(parsed)) return parsed;
      } catch {
        // not JSON
      }
    }
  }
  return null;
}

const LEVELS: Record<string, LogStatus> = {
  critical: 'critical',
  fatal: 'critical',
  emergency: 'critical',
  alert: 'critical',
  error: 'error',
  err: 'error',
  warning: 'warn',
  warn: 'warn',
  informational: 'info',
  information: 'info',
  info: 'info',
  notice: 'info',
  verbose: 'debug',
  debug: 'debug',
  trace: 'trace',
};

/**
 * Azure level names (Critical, Error, Warning, Informational, Verbose; .NET's Information, Trace,
 * Debug) → log status. Numbers are App Insights `SeverityLevel` (0 Verbose … 4 Critical) unless
 * `scale` says they are .NET `LogLevel` ids (0 Trace … 5 Critical, as Functions' `levelId`).
 */
export function azureLevel(v: unknown, scale: 'appinsights' | 'dotnet' = 'appinsights'): LogStatus | null {
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (LEVELS[s]) return LEVELS[s];
    if (/^\d+$/.test(s)) return azureLevel(Number(s), scale);
    return null;
  }
  if (typeof v === 'number' && Number.isInteger(v)) {
    const table: LogStatus[] = scale === 'dotnet' ? ['trace', 'debug', 'info', 'warn', 'error', 'critical'] : ['debug', 'info', 'warn', 'error', 'critical'];
    return table[v] ?? null;
  }
  return null;
}

/** HTTP status → log status (5xx error, 4xx warn). */
export function httpStatusLevel(code: number | null): LogStatus | null {
  if (code === null) return null;
  if (code >= 500) return 'error';
  if (code >= 400) return 'warn';
  return 'info';
}

const CLAIM = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/';
const MS_CLAIM = 'http://schemas.microsoft.com/identity/claims/';

/** Who did it, from Entra claims (a JSON object, or the JSON string alert payloads carry). */
export function claimsIdentity(raw: unknown): { name: string | null; id: string | null; email: string | null } {
  const c = objectOf(raw);
  if (!c) return { name: null, id: null, email: null };
  const upn = str(c[`${CLAIM}upn`]) ?? str(c.upn);
  const email = upn ?? str(c[`${CLAIM}emailaddress`]) ?? str(c.email);
  const name = upn ?? str(c[`${CLAIM}name`]) ?? str(c.name) ?? str(c[`${CLAIM}spn`]) ?? str(c.appid) ?? str(c.azp);
  const id = str(c[`${MS_CLAIM}objectidentifier`]) ?? str(c.oid) ?? str(c.appid);
  return { name, id, email };
}

/** A handful of useful claims (the full set is large and mostly token plumbing). */
export function compactClaims(raw: unknown): Obj | null {
  const c = objectOf(raw);
  if (!c) return null;
  const out: Obj = {};
  const keep: Array<[string, string[]]> = [
    ['upn', [`${CLAIM}upn`, 'upn']],
    ['name', [`${CLAIM}name`, 'name']],
    ['appid', ['appid', 'azp']],
    ['oid', [`${MS_CLAIM}objectidentifier`, 'oid']],
    ['tid', [`${MS_CLAIM}tenantid`, 'tid']],
    ['ipaddr', ['ipaddr']],
    ['spn', [`${CLAIM}spn`]],
  ];
  for (const [to, from] of keep) {
    for (const k of from) {
      const v = str(c[k]);
      if (v) {
        out[to] = v;
        break;
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

/** "East US" / "eastus" / "East US 2" → "eastus" / "eastus2" (ARM's location names). */
export const azureLocation = (v: unknown): string | null => (typeof v === 'string' ? v.toLowerCase().replace(/[^a-z0-9]/g, '') || null : null);

/** Epoch ms from an Azure timestamp (ISO with up to 7 fractional digits, or epoch numbers). */
export function azureTime(...candidates: unknown[]): number | null {
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      const t = Date.parse(c.trim());
      if (Number.isFinite(t)) return t;
      if (/^\d+(\.\d+)?$/.test(c.trim())) return epoch(Number(c.trim()));
    } else if (typeof c === 'number' && Number.isFinite(c) && c > 0) {
      return epoch(c);
    }
  }
  return null;
}

function epoch(n: number): number {
  if (n >= 1e17) return Math.floor(n / 1e6);
  if (n >= 1e14) return Math.floor(n / 1e3);
  if (n >= 1e11) return Math.floor(n);
  return Math.floor(n * 1000);
}

/** Microseconds from an ISO timestamp, keeping the sub-millisecond digits Azure sends. */
export function isoToUs(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  const frac = /\.(\d+)/.exec(s);
  if (!frac) return ms * 1000;
  const digits = (frac[1]! + '000000').slice(0, 6);
  const wholeMs = Math.floor(ms / 1000) * 1000;
  return wholeMs * 1000 + Number(digits);
}

export const MAX_ERRORS = 5;

export function noteError(errors: string[], msg: string): void {
  if (errors.length < MAX_ERRORS && !errors.includes(msg)) errors.push(msg);
}

/** Service Health communications and similar fields are HTML: plain text for details and logs. */
export const stripHtml = (s: string) =>
  s
    .replace(/<br\s*\/?>|<\/p>|<\/li>|<\/tr>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();

export const clipText = (s: string, max = 4000) => (s.length > max ? `${s.slice(0, max)}…` : s);
