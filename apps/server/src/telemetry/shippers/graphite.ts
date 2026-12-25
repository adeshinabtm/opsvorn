// Graphite plaintext protocol (`path value [timestamp]`, tagged `path;k=v value ts`) with
// Telegraf/InfluxDB-style templates that turn path segments into a measurement, field and tags.
import type { MetricSampleInput } from '../metrics/store';

export interface GraphiteTemplate {
  /** Filter nodes (`*` or a glob per node); empty for the default template. */
  filter: Array<RegExp | null>;
  filterText: string;
  /** Parts: "measurement", "measurement*", "field", "field*", a tag name, or "" to skip. */
  parts: string[];
  tags: Record<string, string>;
  /** Rank among the templates that match a path (higher wins). */
  score: number[];
}

export interface GraphiteBatch {
  samples: MetricSampleInput[];
  invalid: number;
  errors: string[];
}

export interface GraphiteParseOptions {
  templates?: GraphiteTemplate[];
  /** Default timestamp (ms) for lines without one. */
  now?: number;
}

const MAX_ERRORS = 5;
const TAG_NAME_RE = /^[^;!^=\s]+$/;
const KEY_PREFIX_RE = /^(vg[il]_[A-Za-z0-9_-]{16,128})\./;
const DECIMAL_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function globNode(node: string): RegExp | null {
  if (node === '*') return null;
  const escaped = node.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^.]*').replace(/\?/g, '[^.]');
  return new RegExp(`^${escaped}$`);
}

/**
 * Parses one template: `[filter] template [tag=value,...]`, e.g.
 * `servers.*.cpu.* .host.measurement.field*` or `host.measurement* region=eu`.
 */
export function parseTemplate(spec: string): GraphiteTemplate {
  const words = spec.trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 3) throw new Error(`invalid template "${spec}": expected [filter] template [tags]`);
  let filterText = '';
  let template: string;
  let tagText = '';
  if (words.length === 3) [filterText, template, tagText] = words as [string, string, string];
  else if (words.length === 2) {
    if (words[1]!.includes('=')) [template, tagText] = words as [string, string];
    else [filterText, template] = words as [string, string];
  } else template = words[0]!;
  const parts = template.split('.');
  let greedy = 0;
  for (const p of parts) {
    if (p !== '' && !/^[A-Za-z_][\w-]*\*?$/.test(p)) throw new Error(`invalid template part "${p}" in "${spec}"`);
    if (p.endsWith('*') && p !== 'measurement*' && p !== 'field*') throw new Error(`only measurement* and field* may end with * (in "${spec}")`);
    if (p.endsWith('*')) greedy++;
  }
  if (greedy > 1) throw new Error(`template "${spec}" has more than one greedy part`);
  const tags: Record<string, string> = {};
  for (const pair of tagText.split(',')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    if (eq <= 0 || eq === pair.length - 1) throw new Error(`invalid template tag "${pair}" in "${spec}"`);
    tags[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  const nodes = filterText ? filterText.split('.') : [];
  const filter = nodes.map(globNode);
  // More nodes first, then exact nodes over globs over `*`, from the left.
  const score = [nodes.length, ...nodes.map((n) => (n === '*' ? 0 : n.includes('*') || n.includes('?') ? 1 : 2))];
  return { filter, filterText, parts, tags, score };
}

/** Parses OPSVORN_GRAPHITE_TEMPLATES entries; invalid ones are reported and skipped. */
export function parseTemplates(specs: string[]): { templates: GraphiteTemplate[]; errors: string[] } {
  const templates: GraphiteTemplate[] = [];
  const errors: string[] = [];
  for (const s of specs) {
    try {
      templates.push(parseTemplate(s));
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  return { templates, errors };
}

function better(a: number[], b: number[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? -1;
    const y = b[i] ?? -1;
    if (x !== y) return x > y;
  }
  return false;
}

/** The most specific template whose filter is a prefix match of the path. */
export function matchTemplate(templates: GraphiteTemplate[], nodes: string[]): GraphiteTemplate | null {
  let best: GraphiteTemplate | null = null;
  for (const t of templates) {
    if (t.filter.length > nodes.length) continue;
    let ok = true;
    for (let i = 0; i < t.filter.length; i++) {
      const f = t.filter[i];
      if (f && !f.test(nodes[i]!)) {
        ok = false;
        break;
      }
    }
    if (ok && (!best || better(t.score, best.score))) best = t;
  }
  return best;
}

/** Applies a template: the metric name is `<measurement>[.<field>]` plus tags from the path. */
export function applyTemplate(t: GraphiteTemplate, nodes: string[]): { name: string; tags: Record<string, string> } {
  const measurement: string[] = [];
  const field: string[] = [];
  const tags: Record<string, string> = { ...t.tags };
  const greedyAt = t.parts.findIndex((p) => p.endsWith('*'));
  const after = greedyAt >= 0 ? t.parts.length - greedyAt - 1 : 0;
  const fromPath = new Set<string>();
  let i = 0;
  for (let p = 0; p < t.parts.length && i < nodes.length; p++) {
    const part = t.parts[p]!;
    let take = 1;
    if (p === greedyAt) take = Math.max(1, nodes.length - i - after);
    const values = nodes.slice(i, i + take);
    i += take;
    if (part === '') continue;
    if (part.startsWith('measurement')) measurement.push(...values);
    else if (part.startsWith('field')) field.push(...values);
    else {
      // A tag named twice in the template joins its segments ("host.host" → "web.eu").
      tags[part] = fromPath.has(part) ? `${tags[part]}.${values.join('.')}` : values.join('.');
      fromPath.add(part);
    }
  }
  const base = measurement.length ? measurement.join('.') : nodes.join('.');
  return { name: field.length ? `${base}.${field.join('.')}` : base, tags };
}

interface Line {
  path: string;
  tags: Record<string, string>;
  value: number;
  timestamp: number | null;
  key: string | null;
}

/** Parses one plaintext line; a string is the reason it was rejected. */
export function parseGraphiteLine(raw: string): Line | string | null {
  const line = raw.trim();
  if (!line || line.startsWith('#')) return null;
  const fields = line.split(/[ \t]+/);
  if (fields.length < 2 || fields.length > 3) return `"${line.slice(0, 80)}": expected <path> <value> [timestamp]`;
  let path = fields[0]!;
  let key: string | null = null;
  const km = KEY_PREFIX_RE.exec(path);
  if (km) {
    key = km[1]!;
    path = path.slice(km[0].length);
  }
  const tags: Record<string, string> = {};
  const semi = path.indexOf(';');
  if (semi >= 0) {
    for (const pair of path.slice(semi + 1).split(';')) {
      const eq = pair.indexOf('=');
      const k = eq > 0 ? pair.slice(0, eq) : '';
      const v = eq > 0 ? pair.slice(eq + 1) : '';
      if (!k || !v || !TAG_NAME_RE.test(k) || v.startsWith('~')) return `${path.slice(0, semi)}: invalid tag "${pair.slice(0, 60)}"`;
      tags[k] = v;
    }
    path = path.slice(0, semi);
  }
  if (!path) return `"${line.slice(0, 80)}": empty metric path`;
  const value = Number(fields[1]);
  if (!DECIMAL_RE.test(fields[1]!) || !Number.isFinite(value)) return `${path}: invalid value "${fields[1]!.slice(0, 40)}"`;
  let timestamp: number | null = null;
  if (fields.length === 3) {
    const ts = Number(fields[2]);
    if (!DECIMAL_RE.test(fields[2]!) || !Number.isFinite(ts)) return `${path}: invalid timestamp "${fields[2]!.slice(0, 40)}"`;
    if (ts >= 0) timestamp = Math.round(ts * 1000);
  }
  return { path, tags, value, timestamp, key };
}

/**
 * Parses newline-separated plaintext lines. `keyOk` decides whether a line's key prefix (or its
 * absence, null) is accepted; rejected lines are counted in `unauthorized`.
 */
export function parseGraphite(lines: string[], opts: GraphiteParseOptions = {}, keyOk?: (key: string | null) => boolean): GraphiteBatch & { unauthorized: number } {
  const now = opts.now ?? Date.now();
  const templates = opts.templates ?? [];
  const out: GraphiteBatch & { unauthorized: number } = { samples: [], invalid: 0, errors: [], unauthorized: 0 };
  for (const raw of lines) {
    const p = parseGraphiteLine(raw);
    if (p === null) continue;
    if (typeof p === 'string') {
      out.invalid++;
      if (out.errors.length < MAX_ERRORS) out.errors.push(p);
      continue;
    }
    if (keyOk && !keyOk(p.key)) {
      out.unauthorized++;
      continue;
    }
    let name = p.path;
    let tags = p.tags;
    if (templates.length && !Object.keys(p.tags).length) {
      const nodes = p.path.split('.');
      const t = matchTemplate(templates, nodes);
      if (t) ({ name, tags } = applyTemplate(t, nodes));
    }
    const sample: MetricSampleInput = { name, kind: 'gauge', timestamp: p.timestamp ?? now, value: p.value, tags };
    if (tags.host) sample.host = tags.host;
    out.samples.push(sample);
  }
  return out;
}

/** The key prefix of a line (`vgi_….path value ts`), without parsing the rest. */
export function lineKey(raw: string): string | null {
  const m = KEY_PREFIX_RE.exec(raw.trimStart());
  return m ? m[1]! : null;
}
