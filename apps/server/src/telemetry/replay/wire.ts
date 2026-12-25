// Validation and normalization of the segments posted by the recorder (sdk/opsvorn-replay.js): the
// envelope is checked, timestamps are corrected for client clock skew, malformed records and nodes
// are dropped, payment card numbers are scrubbed from every recorded string, and the application's
// minimum privacy level is enforced on segments recorded with a weaker one.
import { z } from 'zod';
import {
  maskText,
  REPLAY_LIMITS,
  REPLAY_PRIVACY_LEVELS,
  REPLAY_RECORD_KINDS,
  type ReplayPrivacy,
  type ReplayRecord,
  type ReplayRecordKind,
  scrubCardNumbers,
  strictestPrivacy,
} from '../../shared/replay';

const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PAGE_RE = /^[A-Za-z0-9_-]{4,64}$/;
const KINDS = new Set<string>(REPLAY_RECORD_KINDS);
/** Deepest node tree accepted (the recorder stops at 500). */
const MAX_DEPTH = 600;
// Same lists as the recorder.
const MASKED_ATTR = /^(?:title|alt|placeholder|aria-label|aria-description|aria-valuetext|aria-placeholder|label|value|content|summary|abbr)$/i;
const MEDIA_SRC = /^(?:src|srcset|poster)$/i;
const MEDIA = /^(?:img|video|picture|source|image)$/i;
const FIELD = /^(?:input|textarea|select)$/i;
/** Values the recorder already replaced (secret fields). */
const STARS = /^\**$/;

const zMs = z.number().finite().min(0).max(8.64e15);
const zDim = z.number().finite().min(0).max(100_000).transform(Math.round);

export const replayEnvelopeSchema = z.object({
  v: z.literal(1),
  session: z.string().regex(ID_RE, 'invalid session id'),
  view: z.string().regex(ID_RE, 'invalid view id'),
  page: z.string().regex(PAGE_RE, 'invalid page id'),
  seq: z.number().int().min(0).max(10_000_000),
  from: zMs.optional(),
  to: zMs.optional(),
  url: z.string().optional(),
  name: z.string().optional(),
  w: zDim.optional(),
  h: zDim.optional(),
  privacy: z.string().optional(),
  sdk: z.string().optional(),
  sent_at: zMs.optional(),
  records: z.array(z.unknown()).max(REPLAY_LIMITS.segmentRecords, `at most ${REPLAY_LIMITS.segmentRecords} records per segment`),
});

/** A validated segment, ready to store. */
export interface ReplaySegment {
  session: string;
  view: string;
  page: string;
  seq: number;
  url: string | null;
  /** View name set by the app (OpsvornRum.startView), if any. */
  name: string | null;
  w: number | null;
  h: number | null;
  /** Level the segment is stored with: the recorder's, raised to the application's minimum. */
  privacy: ReplayPrivacy;
  sdk: string | null;
  /** First and last record time (skew-corrected epoch ms). */
  from: number;
  to: number;
  records: ReplayRecord[];
  /** Records dropped as malformed. */
  dropped: number;
}

export type ParseResult = { ok: true; segment: ReplaySegment } | { ok: false; error: string; status?: number };

export interface ParseOptions {
  now?: number;
  /** The application's minimum privacy level. */
  minPrivacy?: ReplayPrivacy;
  maxAgeMs?: number;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 2 ** 31;
/** Rounds and clamps a coordinate or size (they end up in integer columns). */
const int = (v: number, lo: number, hi: number) => Math.round(Math.min(hi, Math.max(lo, v)));
const POS = 10_000_000;
const DIM = 100_000;
/** Level the recorder applied; a missing or unknown one is not trusted to have masked anything. */
const levelOf = (v: unknown): ReplayPrivacy => (typeof v === 'string' && (REPLAY_PRIVACY_LEVELS as readonly string[]).includes(v) ? (v as ReplayPrivacy) : 'allow');

/** What the intake changes in a segment's strings. */
interface Rules {
  /** Mask all text (the `mask` level is enforced). */
  text: boolean;
  /** Mask form values (`mask-user-input` or stricter is enforced). */
  input: boolean;
}

const stars = (s: string) => (STARS.test(s) ? s : '*'.repeat(Math.min(s.length, 50)));
const clean = (s: string) => (s.length >= 13 && !s.startsWith('data:') ? scrubCardNumbers(s) : s);

/** Cleans one attribute value; undefined drops the attribute. */
function cleanAttr(rules: Rules, tag: string | null, name: string, value: string | null): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  if (/^on/i.test(name) || name === 'srcdoc') return undefined;
  if (name === '_css' || name === 'class' || name === 'style' || name === 'id') return value;
  if (rules.input && (name === 'checked' || name === 'selected') && (tag === null || FIELD.test(tag) || tag === 'option')) return undefined;
  if (rules.input && name === 'value' && (tag === null || FIELD.test(tag))) return tag === 'select' ? undefined : stars(value);
  if (rules.text && MEDIA_SRC.test(name) && (tag === null || MEDIA.test(tag))) return undefined;
  if (rules.text && MASKED_ATTR.test(name)) return maskText(value);
  return clean(value);
}

/**
 * Validates and cleans a serialized node in place; returns false when it must be dropped.
 * `editable`: inside a contenteditable element (its text is user input).
 */
function cleanNode(rules: Rules, node: unknown, depth: number, editable: boolean): boolean {
  if (!isObj(node) || !isId(node.id) || depth > MAX_DEPTH) return false;
  const ty = node.ty;
  if (ty === 3) {
    if (typeof node.x !== 'string') return false;
    node.x = rules.text || (rules.input && editable) ? maskText(node.x) : clean(node.x);
    return true;
  }
  if (ty === 1) return typeof node.n === 'string';
  if (ty !== 0 && ty !== 2 && ty !== 5) return false;
  if (!Array.isArray(node.c)) node.c = [];
  if (node.ss !== undefined && !(Array.isArray(node.ss) && node.ss.every((s) => typeof s === 'string'))) delete node.ss;
  if (ty === 2) {
    if (typeof node.n !== 'string' || !/^[A-Za-z][\w:.-]{0,100}$/.test(node.n)) return false;
    const tag = node.n.toLowerCase();
    const attrs = isObj(node.a) ? node.a : {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrs)) {
      const c = typeof v === 'string' ? cleanAttr(rules, tag, k, v) : undefined;
      if (typeof c === 'string') out[k] = c;
    }
    node.a = out;
    const ce = out.contenteditable;
    if (ce !== undefined) editable = ce.toLowerCase() !== 'false';
    if (node.hid !== undefined && !(Array.isArray(node.hid) && node.hid.length === 2 && node.hid.every(isNum))) delete node.hid;
    if (node.sc !== undefined && !(Array.isArray(node.sc) && node.sc.length === 2 && node.sc.every(isNum))) delete node.sc;
    if (node.sr !== undefined && !(isObj(node.sr) && node.sr.ty === 5 && cleanNode(rules, node.sr, depth + 1, editable))) delete node.sr;
  }
  node.c = (node.c as unknown[]).filter((c) => cleanNode(rules, c, depth + 1, editable));
  return true;
}

/** Validates and cleans one record in place; returns false when it must be dropped. */
function cleanRecord(rules: Rules, r: Record<string, unknown>): boolean {
  switch (r.k as ReplayRecordKind) {
    case 'meta':
      r.href = typeof r.href === 'string' ? clean(r.href.slice(0, 4096)) : '';
      if (r.dh !== undefined) {
        if (isNum(r.dh)) r.dh = int(r.dh, 0, POS);
        else delete r.dh;
      }
      if (!isNum(r.w) || !isNum(r.h)) return false;
      r.w = int(r.w, 0, DIM);
      r.h = int(r.h, 0, DIM);
      return true;
    case 'full':
      r.sx = isNum(r.sx) ? int(r.sx, -POS, POS) : 0;
      r.sy = isNum(r.sy) ? int(r.sy, -POS, POS) : 0;
      return isObj(r.node) && r.node.ty === 0 && cleanNode(rules, r.node, 0, false);
    case 'mut': {
      if (r.r !== undefined && !(Array.isArray(r.r) && r.r.every(isId))) return false;
      if (r.a !== undefined) {
        if (!Array.isArray(r.a)) return false;
        r.a = r.a.filter((a) => isObj(a) && isId(a.p) && (a.n === null || isId(a.n)) && cleanNode(rules, a.s, 0, false));
      }
      if (r.at !== undefined) {
        if (!Array.isArray(r.at)) return false;
        r.at = r.at.filter((c) => {
          if (!isObj(c) || !isId(c.id) || !isObj(c.a)) return false;
          const out: Record<string, string | null> = {};
          for (const [k, v] of Object.entries(c.a)) {
            if (v !== null && typeof v !== 'string') continue;
            const value = cleanAttr(rules, null, k, v);
            if (value !== undefined) out[k] = value;
          }
          c.a = out;
          return Object.keys(out).length > 0;
        });
      }
      if (r.tx !== undefined) {
        if (!Array.isArray(r.tx)) return false;
        r.tx = r.tx.filter((c) => {
          if (!isObj(c) || !isId(c.id) || typeof c.x !== 'string') return false;
          c.x = rules.text ? maskText(c.x) : clean(c.x);
          return true;
        });
      }
      return true;
    }
    case 'move':
      return Array.isArray(r.p) && r.p.every((p) => Array.isArray(p) && p.length === 3 && p.every(isNum));
    case 'click':
    case 'dead':
      if (r.tg !== undefined) {
        if (typeof r.tg === 'string') r.tg = r.tg.slice(0, 200);
        else delete r.tg;
      }
      for (const k of ['px', 'py']) {
        const v = r[k];
        if (isNum(v)) r[k] = int(v, -POS, POS);
        else if (v !== undefined) delete r[k];
      }
      if (!isId(r.id) || !isNum(r.x) || !isNum(r.y)) return false;
      r.x = int(r.x, -POS, POS);
      r.y = int(r.y, -POS, POS);
      return true;
    case 'scroll':
      if (r.dh !== undefined) {
        if (isNum(r.dh)) r.dh = int(r.dh, 0, POS);
        else delete r.dh;
      }
      if (!isId(r.id) || !isNum(r.x) || !isNum(r.y)) return false;
      r.x = int(r.x, -POS, POS);
      r.y = int(r.y, -POS, POS);
      return true;
    case 'input':
      if (!isId(r.id)) return false;
      if (r.c !== undefined) return typeof r.c === 'boolean' && !rules.input;
      if (typeof r.v !== 'string') return false;
      r.v = rules.input ? stars(r.v) : clean(r.v);
      return true;
    case 'vp':
      if (!isNum(r.w) || !isNum(r.h)) return false;
      r.w = int(r.w, 0, DIM);
      r.h = int(r.h, 0, DIM);
      return true;
    case 'vis':
      return typeof r.v === 'boolean';
    case 'css':
      if (!isId(r.id)) return false;
      if (r.add !== undefined) return Array.isArray(r.add) && typeof r.add[0] === 'string' && isNum(r.add[1]);
      return isNum(r.del);
    case 'focus':
      return r.id === null || isId(r.id);
    case 'adopt':
      return isId(r.id) && Array.isArray(r.ss) && r.ss.every((s) => typeof s === 'string');
    case 'log':
      if (r.l !== 'warn' && r.l !== 'error') return false;
      if (typeof r.m !== 'string') return false;
      r.m = (rules.text ? maskText(r.m) : clean(r.m)).slice(0, REPLAY_LIMITS.logChars);
      return true;
    default:
      return false;
  }
}

/** Validates a decoded intake body. */
export function parseReplaySegment(body: unknown, opts: ParseOptions = {}): ParseResult {
  const now = opts.now ?? Date.now();
  const res = replayEnvelopeSchema.safeParse(body);
  if (!res.success) {
    const issue = res.error.issues[0];
    return { ok: false, error: `Invalid segment: ${issue?.path.length ? `${issue.path.join('.')}: ` : ''}${issue?.message ?? 'malformed'}` };
  }
  const env = res.data;
  const recorded = levelOf(env.privacy);
  const privacy = strictestPrivacy(recorded, opts.minPrivacy ?? 'allow');
  const order = REPLAY_PRIVACY_LEVELS.indexOf(privacy);
  const rules: Rules = {
    text: privacy === 'mask' && recorded !== 'mask',
    input: order >= REPLAY_PRIVACY_LEVELS.indexOf('mask-user-input') && recorded === 'allow',
  };
  const skew = env.sent_at !== undefined && env.sent_at > 0 ? now - env.sent_at : 0;
  const records: ReplayRecord[] = [];
  let dropped = 0;
  let from = Infinity;
  let to = -Infinity;
  for (const raw of env.records) {
    if (!isObj(raw) || typeof raw.k !== 'string' || !KINDS.has(raw.k) || !isNum(raw.t) || !cleanRecord(rules, raw)) {
      dropped++;
      continue;
    }
    const t = Math.min(now, Math.round((raw.t as number) + skew));
    raw.t = t;
    if (t < from) from = t;
    if (t > to) to = t;
    records.push(raw as unknown as ReplayRecord);
  }
  if (!records.length) return { ok: false, error: 'Invalid segment: no valid records' };
  if (to < now - (opts.maxAgeMs ?? REPLAY_LIMITS.maxSegmentAgeMs)) return { ok: false, error: 'Segment is too old', status: 422 };
  // Records are applied in time order; a stable sort keeps the recorder's order for equal times.
  records.sort((a, b) => a.t - b.t);
  return {
    ok: true,
    segment: {
      session: env.session,
      view: env.view,
      page: env.page,
      seq: env.seq,
      url: env.url ? clean(env.url.slice(0, 4096)) : null,
      name: env.name ? env.name.slice(0, 200) : null,
      w: env.w ?? null,
      h: env.h ?? null,
      privacy,
      sdk: env.sdk ? env.sdk.slice(0, 40) : null,
      from,
      to,
      records,
      dropped,
    },
  };
}
