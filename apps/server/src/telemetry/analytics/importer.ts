// History import from Amplitude, Mixpanel and Segment archives. Every record becomes a Segment
// message and goes through the normal ingest pipeline, so identity merging, the event catalog,
// rollups and sessions work exactly as they do for live data. Records keep their insert ids as
// message ids, or a hash of the record when they have none, so importing a file twice stores
// nothing new.
//
//  - Amplitude: the Export API's JSON lines (`event_type`, `user_id`, `device_id`, `event_time`,
//    `event_properties`, `user_properties`, `groups`, `session_id`…). `$identify` and
//    `$groupidentify` records update people and groups. When an event's `user_properties` change,
//    the person is updated as of that event.
//  - Mixpanel: the raw export API's JSON lines (`{ event, properties: { time, distinct_id, … } }`),
//    including `$identify` / `$create_alias` merges, and people profiles from the Engage API
//    (`{ $distinct_id, $properties }`), one per line or as the `{ results: [...] }` response.
//  - Segment: messages as the Segment archive / S3 destination stores them, one per line.
import { createHash } from 'node:crypto';
import type { Ctx } from '../../engine/context';
import { ingestMessages } from './ingest';
import { retentionDays } from './prune';
import { type NormalizedMessage, normalizeMessage } from './segment';
import { DAY_MS } from './sqlutil';
import type { AnalyticsImportFormat, AnalyticsImportResult } from './types';

export const IMPORT_FORMATS = ['auto', 'amplitude', 'mixpanel', 'segment'] as const;

type Rec = Record<string, unknown>;
type Format = Exclude<AnalyticsImportFormat, 'auto'>;
/** Facts the export states directly; they replace what the Segment normalizer derived. */
type Facts = Partial<Pick<NormalizedMessage, 'browser' | 'os' | 'device' | 'country' | 'version' | 'sessionId'>>;
interface Item {
  raw: Rec;
  facts?: Facts;
}
type Converted = { items: Item[] } | { error: string };
type Read = { line: number; value: unknown } | { line: number; error: string };

const BATCH = 5000;
const MAX_ERRORS = 20;
const MAX_RECORD_CHARS = 256 * 1024;

const isObj = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Rec => (isObj(v) ? v : {});
const iso = (ms: number) => new Date(ms).toISOString();
const hashId = (r: unknown) => `h${createHash('sha1').update(JSON.stringify(r)).digest('hex').slice(0, 24)}`;

function str(v: unknown, max = 255): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

/** Epoch seconds or milliseconds, ISO 8601, or Amplitude's "2024-01-15 10:23:45.123456" (UTC). */
export function importTime(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? Math.round(v > 1e11 ? v : v * 1000) : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return importTime(Number(s));
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(s);
  if (m) {
    const off = m[4];
    const zone = !off || off.toUpperCase() === 'Z' ? 'Z' : off.includes(':') ? off : `${off.slice(0, 3)}:${off.slice(3)}`;
    const t = Date.parse(`${m[1]}T${m[2]}${m[3] ? m[3].slice(0, 4) : ''}${zone}`);
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

let countryCodes: Map<string, string> | null = null;

/** The current code for a retired one (UK -> GB, SU -> RU); other codes come back unchanged. */
function currentRegion(code: string): string {
  try {
    const region = Intl.getCanonicalLocales(`und-${code}`)[0]?.split('-')[1];
    return region && /^[A-Z]{2}$/.test(region) ? region : code;
  } catch {
    return code;
  }
}

/** ISO 3166 code of a country code or English country name (Amplitude exports names). */
export function countryOf(v: unknown): string | null {
  const s = str(v, 100);
  if (!s) return null;
  if (/^[a-z]{2}$/i.test(s)) return currentRegion(s.toUpperCase());
  if (!countryCodes) {
    const codes = new Map<string, string>();
    try {
      const names = new Intl.DisplayNames(['en'], { type: 'region' });
      for (let a = 65; a <= 90; a++) {
        for (let b = 65; b <= 90; b++) {
          const code = String.fromCharCode(a, b);
          const name = names.of(code);
          // Retired codes share their successor's name ("UK" is "United Kingdom" too).
          if (name && name !== code && currentRegion(code) === code) codes.set(name.toLowerCase(), code);
        }
      }
    } catch {
      // Without ICU region names only the aliases below resolve.
    }
    const aliases: Array<[string, string]> = [
      ['united states of america', 'US'],
      ['usa', 'US'],
      ['uk', 'GB'],
      ['great britain', 'GB'],
      ['south korea', 'KR'],
      ['republic of korea', 'KR'],
      ['north korea', 'KP'],
      ['russia', 'RU'],
      ['russian federation', 'RU'],
      ['vietnam', 'VN'],
      ['czech republic', 'CZ'],
      ['turkey', 'TR'],
      ['hong kong', 'HK'],
      ['macau', 'MO'],
      ['macao', 'MO'],
      ['myanmar', 'MM'],
      ['ivory coast', 'CI'],
      ["cote d'ivoire", 'CI'],
      ['taiwan', 'TW'],
      ['iran', 'IR'],
      ['syria', 'SY'],
      ['laos', 'LA'],
      ['bolivia', 'BO'],
      ['venezuela', 'VE'],
      ['tanzania', 'TZ'],
      ['moldova', 'MD'],
      ['palestine', 'PS'],
      ['the netherlands', 'NL'],
      ['congo (kinshasa)', 'CD'],
      ['congo (brazzaville)', 'CG'],
    ];
    for (const [name, code] of aliases) codes.set(name, code);
    countryCodes = codes;
  }
  return countryCodes.get(s.toLowerCase()) ?? null;
}

/** OS names as the RUM user-agent parser reports them. */
function osOf(v: string | null): string | null {
  if (!v) return null;
  const s = v.toLowerCase();
  if (/iphone|ipad|ipod|^ios/.test(s)) return 'iOS';
  if (s.includes('android')) return 'Android';
  if (/chrome ?os|cros/.test(s)) return 'ChromeOS';
  if (/mac|os x/.test(s)) return 'macOS';
  if (s.includes('windows')) return 'Windows';
  if (/linux|ubuntu|debian|fedora/.test(s)) return 'Linux';
  return v.slice(0, 64);
}

function deviceOf(model: string | null, os: string | null, browser: boolean): string | null {
  if (model && /ipad|tablet/i.test(model)) return 'tablet';
  if (model && /iphone|ipod|android|phone|mobile|galaxy|pixel/i.test(model)) return 'mobile';
  if (os === 'iOS' || os === 'Android') return 'mobile';
  if (os === 'macOS' || os === 'Windows' || os === 'Linux' || os === 'ChromeOS') return 'desktop';
  return browser ? 'desktop' : null;
}

// ------------------------------------------------------------------ Amplitude

const AMPLITUDE_PAGE = '[Amplitude] Page Viewed';
const AMPLITUDE_PAGE_PROPS = ['[Amplitude] Page Path', '[Amplitude] Page URL', '[Amplitude] Page Location', '[Amplitude] Page Title'];

/** User properties as of the event; `$set` / `$setOnce` operations are applied, other operations skipped. */
function amplitudeTraits(v: unknown): Rec {
  const p = obj(v);
  if (isObj(p.$set) || isObj(p.$setOnce)) return { ...obj(p.$setOnce), ...obj(p.$set) };
  const out: Rec = {};
  for (const [k, val] of Object.entries(p)) if (!k.startsWith('$')) out[k] = val;
  return out;
}

/** The first group of `groups` (`{ company: ["acme"] }` or `{ company: "acme" }`). */
function firstGroup(v: unknown): string | null {
  for (const val of Object.values(obj(v))) {
    const id = Array.isArray(val) ? str(val[0]) : str(val);
    if (id) return id;
  }
  return null;
}

function sessionNumber(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Person key → last user properties / group sent, so unchanged state isn't re-sent with every event. */
type Seen = Map<string, string>;

function fromAmplitude(r: Rec, seen: Seen): Converted {
  const name = str(r.event_type, 200);
  if (!name) return { error: 'missing "event_type"' };
  const userId = str(r.user_id);
  const amplitudeId = str(r.amplitude_id);
  const anonymousId = str(r.device_id) ?? (!userId && amplitudeId ? `amplitude:${amplitudeId}` : null);
  const groupId = firstGroup(r.groups);
  if (!userId && !anonymousId) return name === '$groupidentify' ? { items: [] } : { error: 'missing "user_id" and "device_id"' };
  const ts = importTime(r.event_time) ?? importTime(r.client_event_time) ?? importTime(r.server_upload_time) ?? importTime(r.server_received_time);
  if (ts === null) return { error: 'missing or invalid "event_time"' };
  const base = { userId, anonymousId, timestamp: iso(ts) };
  if (name === '$groupidentify') {
    return { items: groupId ? [{ raw: { ...base, type: 'group', groupId, traits: obj(r.group_properties) } }] : [] };
  }

  const items: Item[] = [];
  const who = userId ?? anonymousId!;
  const traits = amplitudeTraits(r.user_properties);
  if (Object.keys(traits).length) {
    const key = JSON.stringify(traits);
    if (seen.get(`t:${who}`) !== key) {
      seen.set(`t:${who}`, key);
      items.push({ raw: { ...base, type: 'identify', traits } });
    }
  }
  if (groupId && seen.get(`g:${who}`) !== groupId) {
    seen.set(`g:${who}`, groupId);
    items.push({ raw: { ...base, type: 'group', groupId, traits: {} } });
  }
  if (name === '$identify') return { items };

  // Web events carry the browser in os_name and the operating system in device_family.
  const web = String(r.platform ?? '').toLowerCase() === 'web';
  const os = web ? osOf(str(r.device_family)) : osOf(str(r.os_name));
  const facts: Facts = {
    browser: web ? str(r.os_name, 64) : null,
    os,
    device: deviceOf(str(r.device_type) ?? str(r.device_family) ?? str(r.device_model), os, web),
    country: countryOf(r.country),
    version: str(r.version_name, 64) ?? str(r.app_version, 64),
  };
  const session = sessionNumber(r.session_id);
  if (session) facts.sessionId = `amplitude:${anonymousId ?? userId}:${session}`;
  const messageId = str(r.$insert_id) ?? str(r.insert_id) ?? str(r.uuid) ?? hashId(r);
  const context: Rec = { library: { name: 'amplitude-import', version: str(r.library, 100) } };
  const locale = str(r.language, 64);
  if (locale) context.locale = locale;
  const properties = { ...obj(r.event_properties) };
  if (name === AMPLITUDE_PAGE) {
    const path = str(properties['[Amplitude] Page Path'], 1000);
    const url = str(properties['[Amplitude] Page URL'], 2000) ?? str(properties['[Amplitude] Page Location'], 2000);
    const title = str(properties['[Amplitude] Page Title'], 500);
    for (const k of AMPLITUDE_PAGE_PROPS) delete properties[k];
    if (path) properties.path = path;
    if (url) properties.url = url;
    if (title) properties.title = title;
    items.push({ raw: { ...base, type: 'page', messageId, groupId, context, properties }, facts });
  } else {
    items.push({ raw: { ...base, type: 'track', event: name, messageId, groupId, context, properties }, facts });
  }
  return { items };
}

// ------------------------------------------------------------------ Mixpanel

const MIXPANEL_PAGE = '$mp_web_page_view';
/** Properties stored as event columns, or delivery metadata. */
const MIXPANEL_SYSTEM = new Set([
  'time',
  'distinct_id',
  'token',
  '$insert_id',
  '$user_id',
  '$device_id',
  '$had_persisted_distinct_id',
  'mp_lib',
  '$lib_version',
  'mp_processing_time_ms',
  '$mp_api_endpoint',
  '$mp_api_timestamp_ms',
  '$import',
  '$browser',
  '$browser_version',
  '$os',
  '$os_version',
  '$device',
  '$model',
  '$manufacturer',
  '$brand',
  '$carrier',
  '$radio',
  '$wifi',
  '$screen_height',
  '$screen_width',
  '$screen_dpi',
  'mp_country_code',
  '$city',
  '$region',
  '$current_url',
  '$referrer',
  '$referring_domain',
  '$app_version_string',
  '$app_release',
  '$app_build_number',
  'current_url_path',
  'current_page_title',
  'current_domain',
  'current_url_protocol',
  'current_url_search',
]);
/** Reserved people properties kept as traits under their usual names. */
const MIXPANEL_TRAITS: Record<string, string> = {
  $email: 'email',
  $name: 'name',
  $first_name: 'firstName',
  $last_name: 'lastName',
  $phone: 'phone',
  $created: 'createdAt',
  $avatar: 'avatar',
};

/**
 * Simplified ID merge sends `$user_id` and `$device_id`. Original ID merge sends the device id as
 * the distinct id (or `$device:<id>`) until identify; any other distinct id is a user id.
 */
const mixpanelId = (v: unknown): string | null => {
  const id = str(v);
  return id?.startsWith('$device:') ? id.slice(8) || null : id;
};

function mixpanelIds(p: Rec): { userId: string | null; anonymousId: string | null } {
  const distinct = str(p.distinct_id);
  const device = str(p.$device_id);
  let userId = str(p.$user_id);
  let anonymousId = device;
  if (!userId && distinct) {
    if (distinct.startsWith('$device:')) {
      if (!anonymousId) anonymousId = distinct.slice(8) || null;
    } else if (distinct !== device) userId = distinct;
  }
  return { userId, anonymousId };
}

function fromMixpanelProfile(r: Rec, now: number): Converted {
  const distinct = str(r.$distinct_id);
  if (!distinct) return { error: 'missing "$distinct_id"' };
  const props = obj(r.$properties);
  const traits: Rec = {};
  for (const [k, v] of Object.entries(props)) {
    const renamed = MIXPANEL_TRAITS[k];
    if (renamed) traits[renamed] = v;
    else if (!k.startsWith('$')) traits[k] = v;
  }
  if (!Object.keys(traits).length) return { items: [] };
  const ids = distinct.startsWith('$device:') ? { anonymousId: distinct.slice(8) } : { userId: distinct };
  const ts = Math.min(importTime(props.$last_seen) ?? now, now);
  return { items: [{ raw: { type: 'identify', ...ids, traits, timestamp: iso(ts) } }] };
}

function fromMixpanel(r: Rec, now: number): Converted {
  if (r.$distinct_id !== undefined && r.event === undefined) return fromMixpanelProfile(r, now);
  const name = str(r.event, 200);
  if (!name) return { error: 'missing "event"' };
  const p = obj(r.properties);
  const ts = importTime(p.time);
  if (ts === null) return { error: 'missing or invalid "properties.time"' };
  const timestamp = iso(ts);
  if (name === '$identify') {
    const previousId = mixpanelId(p.$anon_distinct_id);
    const userId = str(p.$identified_id) ?? str(p.distinct_id);
    return { items: previousId && userId && previousId !== userId ? [{ raw: { type: 'alias', previousId, userId, timestamp } }] : [] };
  }
  if (name === '$create_alias') {
    const alias = str(p.alias);
    const original = mixpanelId(p.distinct_id);
    return { items: alias && original && alias !== original ? [{ raw: { type: 'alias', previousId: original, userId: alias, timestamp } }] : [] };
  }
  const { userId, anonymousId } = mixpanelIds(p);
  if (!userId && !anonymousId) return { error: 'missing "properties.distinct_id"' };

  const browser = str(p.$browser, 64);
  const os = osOf(str(p.$os));
  const facts: Facts = {
    browser,
    os,
    device: deviceOf(str(p.$device) ?? str(p.$model), os, Boolean(browser)),
    country: countryOf(p.mp_country_code),
    version: str(p.$app_version_string, 64) ?? str(p.$app_release, 64),
  };
  const properties: Rec = {};
  for (const [k, v] of Object.entries(p)) if (!MIXPANEL_SYSTEM.has(k)) properties[k] = v;
  const page: Rec = {};
  const url = str(p.$current_url, 2000);
  const referrer = str(p.$referrer, 2000);
  if (url) page.url = url;
  if (referrer && referrer !== '$direct') page.referrer = referrer;
  const context: Rec = { library: { name: 'mixpanel-import', version: str(p.mp_lib, 100) }, page };
  const messageId = str(p.$insert_id) ?? hashId(r);
  if (name === MIXPANEL_PAGE) {
    const path = str(p.current_url_path, 1000);
    const title = str(p.current_page_title, 500);
    if (path) page.path = path;
    if (title) page.title = title;
    return { items: [{ raw: { type: 'page', userId, anonymousId, timestamp, messageId, context, properties }, facts }] };
  }
  return { items: [{ raw: { type: 'track', event: name, userId, anonymousId, timestamp, messageId, context, properties }, facts }] };
}

// ------------------------------------------------------------------ Segment

function fromSegment(r: Rec): Converted {
  const raw: Rec = { ...r };
  // Archived messages carry their final (clock-corrected) timestamp: a sentAt would shift them to
  // the import time.
  delete raw.sentAt;
  delete raw.writeKey;
  const ts = importTime(raw.timestamp ?? raw.originalTimestamp ?? raw.receivedAt);
  if (ts === null) return { error: 'missing or invalid "timestamp"' };
  raw.timestamp = iso(ts);
  if (raw.type === undefined && raw.event !== undefined) raw.type = 'track';
  if (raw.messageId === undefined && raw.message_id === undefined) raw.messageId = hashId(r);
  // Segment's enrichment stores country names.
  return { items: [{ raw, facts: { country: countryOf(obj(obj(raw.context).location).country) } }] };
}

// ------------------------------------------------------------------ reading

export function detectFormat(r: Rec): Format | null {
  if (r.event_type !== undefined) return 'amplitude';
  if (r.$distinct_id !== undefined) return 'mixpanel';
  if (typeof r.type === 'string') return 'segment';
  const p = obj(r.properties);
  if (r.event !== undefined && (p.distinct_id !== undefined || p.time !== undefined)) return 'mixpanel';
  if (r.event !== undefined && (r.userId !== undefined || r.anonymousId !== undefined)) return 'segment';
  return null;
}

/** A JSON array of records, or Mixpanel's Engage API response (`{ results: [...] }`). */
function listOf(v: unknown): unknown[] | null {
  if (Array.isArray(v)) return v;
  if (isObj(v) && Array.isArray(v.results) && v.event === undefined && v.event_type === undefined) return v.results;
  return null;
}

function* expand(v: unknown, line: number): Generator<Read> {
  const list = listOf(v);
  if (!list) {
    yield { line, value: v };
    return;
  }
  for (let i = 0; i < list.length; i++) yield { line: line + i, value: list[i] };
}

/** Records of JSON lines, a JSON array or one JSON document; `line` is the line (or array position). */
function* readRecords(input: string): Generator<Read> {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const start = text.length - text.trimStart().length;
  const firstEnd = text.indexOf('\n', start);
  const firstLine = text.slice(start, firstEnd < 0 ? text.length : firstEnd).trim();
  if (firstLine.startsWith('[') || firstLine.startsWith('{')) {
    let complete = true;
    try {
      JSON.parse(firstLine);
    } catch {
      complete = false;
    }
    if (!complete) {
      // A pretty-printed array or document; JSON lines with a broken first line are read line by line.
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch {
        doc = undefined;
      }
      if (doc !== undefined) {
        yield* expand(doc, 1);
        return;
      }
    }
  }
  let pos = 0;
  let line = 0;
  while (pos < text.length) {
    let end = text.indexOf('\n', pos);
    if (end < 0) end = text.length;
    line++;
    const raw = text.slice(pos, end).trim();
    pos = end + 1;
    if (!raw) continue;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      yield { line, error: 'invalid JSON' };
      continue;
    }
    if (raw.length > MAX_RECORD_CHARS && !listOf(value)) {
      yield { line, error: 'record exceeds 256 KB' };
      continue;
    }
    yield* expand(value, line);
  }
}

// ------------------------------------------------------------------ import

export interface ImportOptions {
  format?: AnalyticsImportFormat;
  /** Source the events are attributed to (and deduplicated within). */
  sourceId?: string | null;
  now?: number;
}

const isEvent = (m: NormalizedMessage) => m.type === 'track' || m.type === 'page' || m.type === 'screen';

/** Imports an export file's text; problems are reported per record and never abort the import. */
export async function importHistory(ctx: Pick<Ctx, 'db' | 'mutex'>, text: string, opts: ImportOptions = {}): Promise<AnalyticsImportResult> {
  const started = Date.now();
  const now = opts.now ?? started;
  const oldest = now - retentionDays() * DAY_MS;
  const forced = opts.format && opts.format !== 'auto' ? opts.format : null;
  const res: AnalyticsImportResult = {
    format: forced ?? 'auto',
    records: 0,
    events: 0,
    duplicates: 0,
    profiles: 0,
    tooOld: 0,
    skipped: 0,
    errors: [],
    from: null,
    to: null,
    tookMs: 0,
  };
  const seen: Seen = new Map();
  let batch: NormalizedMessage[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const r = await ingestMessages(ctx, batch, { sourceId: opts.sourceId ?? null, receivedAt: now });
    res.events += r.stored;
    res.duplicates += r.duplicates;
    batch = [];
  };
  const skip = (line: number, error: string) => {
    res.skipped++;
    if (res.errors.length < MAX_ERRORS) res.errors.push({ line, error });
  };

  for (const rec of readRecords(text)) {
    res.records++;
    if ('error' in rec) {
      skip(rec.line, rec.error);
      continue;
    }
    if (!isObj(rec.value)) {
      skip(rec.line, 'record is not a JSON object');
      continue;
    }
    const format = forced ?? detectFormat(rec.value);
    if (!format) {
      skip(rec.line, 'not an Amplitude, Mixpanel or Segment record');
      continue;
    }
    if (res.format === 'auto') res.format = format;
    const converted = format === 'amplitude' ? fromAmplitude(rec.value, seen) : format === 'mixpanel' ? fromMixpanel(rec.value, now) : fromSegment(rec.value);
    if ('error' in converted) {
      skip(rec.line, converted.error);
      continue;
    }
    const messages: NormalizedMessage[] = [];
    let error: string | null = null;
    for (const item of converted.items) {
      const n = normalizeMessage(item.raw, { receivedAt: now, dedupScope: opts.sourceId ?? `import:${format}` });
      if (!n.ok) {
        error = n.error;
        break;
      }
      const m = n.message;
      for (const [key, value] of Object.entries(item.facts ?? {}) as Array<[keyof Facts, string | null | undefined]>) if (value) m[key] = value;
      messages.push(m);
    }
    if (error) {
      skip(rec.line, error);
      continue;
    }
    for (const m of messages) {
      if (isEvent(m)) {
        if (m.ts < oldest) {
          res.tooOld++;
          continue;
        }
        res.from = res.from === null ? m.ts : Math.min(res.from, m.ts);
        res.to = res.to === null ? m.ts : Math.max(res.to, m.ts);
      } else res.profiles++;
      batch.push(m);
    }
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  res.tookMs = Date.now() - started;
  return res;
}
