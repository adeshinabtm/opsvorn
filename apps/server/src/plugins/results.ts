// Turns what plugin code returns into Opsvorn's shapes: check outcomes and data source results. Plugin
// output is untrusted JSON, so everything is type-checked, clipped and capped here.
import type { RunOutcome } from '../checks/index';
import type { CheckFact } from '../shared/types';

const UP = new Set(['up', 'ok', 'pass', 'passed', 'success', 'healthy', 'true']);
const DEGRADED = new Set(['degraded', 'warn', 'warning']);

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function factValue(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : null;
  if (typeof v === 'string' || typeof v === 'boolean') return clip(String(v), 200);
  try {
    return clip(JSON.stringify(v), 200);
  } catch {
    return null;
  }
}

/** Facts from a check's `metrics` ({name: value} or [{label|name, value}]). */
function toFacts(metrics: unknown): CheckFact[] {
  const out: CheckFact[] = [];
  if (Array.isArray(metrics)) {
    for (const m of metrics.slice(0, 30)) {
      if (!m || typeof m !== 'object') continue;
      const r = m as Record<string, unknown>;
      const label = typeof r.label === 'string' ? r.label : typeof r.name === 'string' ? r.name : '';
      const value = factValue(r.value);
      if (label && value !== null) out.push({ label: clip(label, 80), value: typeof r.unit === 'string' ? `${value} ${clip(r.unit, 20)}` : value });
    }
  } else if (metrics && typeof metrics === 'object') {
    for (const [k, v] of Object.entries(metrics as Record<string, unknown>).slice(0, 30)) {
      const value = factValue(v);
      if (value !== null) out.push({ label: clip(k, 80), value });
    }
  }
  return out;
}

/**
 * A check's return value as a run outcome: `{ status, message?, latencyMs?, metrics? }`. Status up/ok
 * is up; degraded/warn is up with the message kept (the monitor's latency threshold decides
 * "degraded"); anything else is down.
 */
export function toCheckOutcome(raw: unknown, elapsedMs: number): RunOutcome {
  const elapsed = Math.max(0, Math.round(elapsedMs));
  if (typeof raw === 'boolean') return { status: raw ? 'up' : 'down', latencyMs: elapsed, message: raw ? 'OK' : 'Check failed' };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { status: 'down', latencyMs: elapsed, message: 'The check returned no result (expected { status, message })' };
  const r = raw as Record<string, unknown>;
  const status = typeof r.status === 'string' ? r.status.trim().toLowerCase() : r.status === true ? 'up' : r.status === false ? 'down' : '';
  const up = UP.has(status);
  const degraded = DEGRADED.has(status);
  const latencyMs = typeof r.latencyMs === 'number' && Number.isFinite(r.latencyMs) && r.latencyMs >= 0 ? Math.min(Math.round(r.latencyMs), 3_600_000) : elapsed;
  let message = typeof r.message === 'string' ? clip(r.message.trim(), 1000) : '';
  if (!message) message = up ? 'OK' : degraded ? 'Degraded' : status && status !== 'down' && status !== 'fail' && status !== 'failed' ? `Check failed (status "${clip(status, 20)}")` : 'Check failed';
  else if (degraded && !/^degraded\b/i.test(message)) message = `Degraded: ${message}`;
  const facts = toFacts(r.metrics);
  const outcome: RunOutcome = { status: up || degraded ? 'up' : 'down', latencyMs, message };
  if (facts.length) outcome.details = { facts };
  return outcome;
}

// ------------------------------------------------------------------ data sources

export interface SeriesResult {
  kind: 'series';
  series: Array<{ name: string; tags: Record<string, string>; points: Array<[number, number | null]> }>;
}

export type ColumnType = 'string' | 'number' | 'boolean' | 'time';

export interface TableResult {
  kind: 'table';
  columns: Array<{ name: string; type: ColumnType }>;
  rows: Array<Array<string | number | boolean | null>>;
}

export type DatasourceResult = SeriesResult | TableResult;

export const DATASOURCE_LIMITS = { maxSeries: 50, maxPoints: 5000, maxRows: 5000, maxColumns: 50 };

/** Epoch ms from a number (seconds or ms) or a date string. */
function toTime(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e11 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return toTime(n);
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof v === 'boolean') return v ? 1 : 0;
  return null;
}

function toCell(v: unknown): string | number | boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return clip(v, 2000);
  if (typeof v === 'boolean') return v;
  try {
    return clip(JSON.stringify(v), 2000);
  } catch {
    return null;
  }
}

function toTags(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!v || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [k, x] of Object.entries(v as Record<string, unknown>).slice(0, 20)) if (x !== null && x !== undefined) out[clip(k, 100)] = clip(String(x), 200);
  return out;
}

function toPoints(v: unknown): Array<[number, number | null]> {
  if (!Array.isArray(v)) return [];
  const out: Array<[number, number | null]> = [];
  for (const p of v) {
    if (out.length >= DATASOURCE_LIMITS.maxPoints) break;
    let t: number | null = null;
    let value: number | null = null;
    if (Array.isArray(p)) {
      t = toTime(p[0]);
      value = toNumber(p[1]);
    } else if (p && typeof p === 'object') {
      const r = p as Record<string, unknown>;
      t = toTime(r.t ?? r.time ?? r.ts ?? r.timestamp ?? r.x);
      value = toNumber(r.v ?? r.value ?? r.y);
    }
    if (t !== null) out.push([t, value]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function columnType(values: unknown[], name: string): ColumnType {
  const present = values.filter((v) => v !== null && v !== undefined && v !== '');
  if (!present.length) return 'string';
  if (present.every((v) => typeof v === 'number')) return /^(time|timestamp|ts|date)$/i.test(name) ? 'time' : 'number';
  if (present.every((v) => typeof v === 'boolean')) return 'boolean';
  if (/^(time|timestamp|date)$/i.test(name) && present.every((v) => typeof v === 'string' && Number.isFinite(Date.parse(v)))) return 'time';
  return 'string';
}

const COLUMN_TYPES = new Set<ColumnType>(['string', 'number', 'boolean', 'time']);

function toTable(columnsRaw: unknown, rowsRaw: unknown): TableResult {
  const rowsIn = Array.isArray(rowsRaw) ? rowsRaw.slice(0, DATASOURCE_LIMITS.maxRows) : [];
  let names: string[] = [];
  const declared = new Map<string, ColumnType>();
  if (Array.isArray(columnsRaw)) {
    for (const c of columnsRaw.slice(0, DATASOURCE_LIMITS.maxColumns)) {
      if (typeof c === 'string') names.push(clip(c, 100));
      else if (c && typeof c === 'object' && typeof (c as { name?: unknown }).name === 'string') {
        const name = clip((c as { name: string }).name, 100);
        names.push(name);
        const t = (c as { type?: unknown }).type;
        if (typeof t === 'string' && COLUMN_TYPES.has(t as ColumnType)) declared.set(name, t as ColumnType);
      }
    }
  }
  if (!names.length) {
    const seen = new Set<string>();
    for (const r of rowsIn) {
      if (r && typeof r === 'object' && !Array.isArray(r)) for (const k of Object.keys(r)) if (seen.size < DATASOURCE_LIMITS.maxColumns) seen.add(clip(k, 100));
    }
    names = [...seen];
  }
  const rows = rowsIn.map((r) => {
    if (Array.isArray(r)) return names.map((_, i) => toCell(r[i]));
    if (r && typeof r === 'object') return names.map((n) => toCell((r as Record<string, unknown>)[n]));
    return names.map((_, i) => (i === 0 ? toCell(r) : null));
  });
  const columns = names.map((name, i) => ({ name, type: declared.get(name) ?? columnType(rows.map((row) => row[i]), name) }));
  return { kind: 'table', columns, rows };
}

/**
 * A data source's return value as series or a table. Accepts `{ series: [{ name, tags?, points }] }`
 * (points as [time, value] pairs or {t, v} objects), `{ columns?, rows }` and a bare array of rows.
 */
export function toDatasourceResult(raw: unknown, prefer: 'series' | 'table' | 'auto' = 'auto'): DatasourceResult {
  if (Array.isArray(raw)) return toTable(undefined, raw);
  if (!raw || typeof raw !== 'object') throw new Error('The data source returned no data (expected { series } or { columns, rows })');
  const r = raw as Record<string, unknown>;
  const kind = r.kind === 'series' || r.kind === 'table' ? r.kind : Array.isArray(r.series) ? 'series' : Array.isArray(r.rows) ? 'table' : null;
  if (kind === 'series') {
    const list = Array.isArray(r.series) ? r.series.slice(0, DATASOURCE_LIMITS.maxSeries) : [];
    const series = list.map((s, i) => {
      const o = s && typeof s === 'object' ? (s as Record<string, unknown>) : {};
      return { name: typeof o.name === 'string' && o.name ? clip(o.name, 200) : `series ${i + 1}`, tags: toTags(o.tags), points: toPoints(o.points ?? o.data) };
    });
    const result: SeriesResult = { kind: 'series', series };
    return prefer === 'table' ? seriesToTable(result) : result;
  }
  if (kind === 'table') return toTable(r.columns, r.rows);
  throw new Error('The data source returned an unknown shape (expected { series } or { columns, rows })');
}

function seriesToTable(s: SeriesResult): TableResult {
  const rows: TableResult['rows'] = [];
  for (const series of s.series) for (const [t, v] of series.points) if (rows.length < DATASOURCE_LIMITS.maxRows) rows.push([series.name, t, v]);
  return {
    kind: 'table',
    columns: [
      { name: 'series', type: 'string' },
      { name: 'time', type: 'time' },
      { name: 'value', type: 'number' },
    ],
    rows,
  };
}
