// Session Replay: the recording format written by the browser recorder (telemetry/replay/sdk/
// opsvorn-replay.js), stored by the intake and rebuilt by the player (shared/replay-player.ts), plus
// the API types and the privacy helpers shared by the server and the web UI. No Node-only imports.

export const REPLAY_FORMAT_VERSION = 1;

/**
 * How much of the page is recorded, from least to most private. `hide` is only valid on an element
 * (`data-opsvorn-privacy="hide"`): the element is replaced by an empty placeholder of the same size.
 */
export const REPLAY_PRIVACY_LEVELS = ['allow', 'mask-user-input', 'mask'] as const;
export type ReplayPrivacy = (typeof REPLAY_PRIVACY_LEVELS)[number];
export const REPLAY_DEFAULT_PRIVACY: ReplayPrivacy = 'mask-user-input';

export const REPLAY_PRIVACY_LABELS: Record<ReplayPrivacy, { label: string; description: string }> = {
  allow: { label: 'Allow', description: 'Records text as shown. Form values are still masked when they look sensitive (passwords, card fields, one-time codes).' },
  'mask-user-input': { label: 'Mask user input', description: 'Records page text but masks every value typed into form fields, text areas and editable content.' },
  mask: { label: 'Mask all', description: 'Masks all text, form values and images; only the layout and interactions are recorded.' },
};

/** The stricter of two privacy levels. */
export function strictestPrivacy(a: ReplayPrivacy, b: ReplayPrivacy): ReplayPrivacy {
  return REPLAY_PRIVACY_LEVELS.indexOf(a) >= REPLAY_PRIVACY_LEVELS.indexOf(b) ? a : b;
}

export const REPLAY_LIMITS = {
  /** One intake request, as sent (usually gzip-compressed). */
  bodyBytes: 2 * 1024 * 1024,
  /** One intake request after decompression. */
  decompressedBytes: 16 * 1024 * 1024,
  /** Records in one segment. */
  segmentRecords: 20_000,
  /** Stored (compressed) bytes per session; the recorder is told to stop beyond this. */
  sessionBytes: 64 * 1024 * 1024,
  /** Segments older than this (after clock-skew correction) are dropped. */
  maxSegmentAgeMs: 6 * 3600_000,
  /** Interactions (clicks, dead and rage clicks) extracted from one segment for heatmaps. */
  interactionsPerSegment: 500,
  /** Decompressed bytes returned by one page of the segments endpoint (at least one segment). */
  segmentsPageBytes: 8 * 1024 * 1024,
  /** Console messages keep at most this many characters. */
  logChars: 500,
} as const;

/** Clicks on one element at least this often within REPLAY_RAGE_WINDOW_MS make a rage click. */
export const REPLAY_RAGE_CLICKS = 3;
export const REPLAY_RAGE_WINDOW_MS = 1000;
/** Gaps without user activity longer than this are skipped by the player ("skip inactivity"). */
export const REPLAY_INACTIVITY_MS = 5000;

// ---------------------------------------------------------------- recording format

/** Serialized DOM nodes. Element and attribute names are kept as written (SVG is case-sensitive). */
export type ReplayNode = ReplayDocumentNode | ReplayDoctypeNode | ReplayElementNode | ReplayTextNode | ReplayShadowNode;

export interface ReplayDocumentNode {
  id: number;
  ty: 0;
  c: ReplayNode[];
  /** Text of the constructed stylesheets adopted by the document (`document.adoptedStyleSheets`). */
  ss?: string[];
}

export interface ReplayDoctypeNode {
  id: number;
  ty: 1;
  n: string;
  p?: string;
  s?: string;
}

export interface ReplayElementNode {
  id: number;
  ty: 2;
  /** Tag name, lowercase for HTML. */
  n: string;
  /**
   * Attributes after privacy rules. Special names: `_css` holds the text of a readable stylesheet
   * (a `<style>` or `<link rel=stylesheet>` whose rules were inlined); `value` and `checked` carry
   * form state.
   */
  a: Record<string, string>;
  c: ReplayNode[];
  /** 1 for SVG elements. */
  ns?: 1;
  /** Open shadow root. */
  sr?: ReplayShadowNode;
  /** Not recorded (privacy `hide`, canvas, iframe, masked images): a placeholder of this size. */
  hid?: [number, number];
  /** Scroll offset of a scrolled element. */
  sc?: [number, number];
}

export interface ReplayTextNode {
  id: number;
  ty: 3;
  x: string;
}

export interface ReplayShadowNode {
  id: number;
  ty: 5;
  c: ReplayNode[];
  /** Text of the constructed stylesheets adopted by the shadow root. */
  ss?: string[];
}

export interface ReplayAdd {
  /** Parent node id. */
  p: number;
  /** Next sibling id (null: append). */
  n: number | null;
  s: ReplayNode;
}

interface RecordBase {
  /** Epoch milliseconds (client clock, corrected for skew by the intake). */
  t: number;
}

/** First record of a view or of a tab coming back into view: page URL and viewport. */
export interface ReplayMetaRecord extends RecordBase {
  k: 'meta';
  href: string;
  w: number;
  h: number;
  /** Document height (scroll maps). */
  dh?: number;
}

export interface ReplayFullRecord extends RecordBase {
  k: 'full';
  node: ReplayDocumentNode;
  /** Window scroll offset. */
  sx: number;
  sy: number;
}

export interface ReplayMutationRecord extends RecordBase {
  k: 'mut';
  /** Added subtrees, in the order they must be inserted. */
  a?: ReplayAdd[];
  /** Removed node ids (applied first). */
  r?: number[];
  /** Attribute changes; null removes the attribute. */
  at?: Array<{ id: number; a: Record<string, string | null> }>;
  /** Text changes. */
  tx?: Array<{ id: number; x: string }>;
}

/** Pointer positions in viewport pixels: [x, y, milliseconds after `t`]. */
export interface ReplayMoveRecord extends RecordBase {
  k: 'move';
  p: Array<[number, number, number]>;
}

export interface ReplayClickRecord extends RecordBase {
  k: 'click';
  /** Clicked element. */
  id: number;
  /** Viewport position. */
  x: number;
  y: number;
  /** Page (document) position, for heatmaps. */
  px?: number;
  py?: number;
  /** Short description of the element (`button#pay.primary`), never its text. */
  tg?: string;
}

/** A click that changed nothing on the page within a second (no mutation, scroll, input or navigation). */
export interface ReplayDeadClickRecord extends RecordBase {
  k: 'dead';
  id: number;
  x: number;
  y: number;
  px?: number;
  py?: number;
  tg?: string;
}

export interface ReplayScrollRecord extends RecordBase {
  k: 'scroll';
  /** Scrolled element, or the document node for the window. */
  id: number;
  x: number;
  y: number;
  /** Document height, for window scrolls (scroll maps). */
  dh?: number;
}

export interface ReplayInputRecord extends RecordBase {
  k: 'input';
  id: number;
  /** New value (already masked by the recorder). */
  v?: string;
  /** New checked state of a checkbox or radio button. */
  c?: boolean;
}

export interface ReplayViewportRecord extends RecordBase {
  k: 'vp';
  w: number;
  h: number;
}

export interface ReplayVisibilityRecord extends RecordBase {
  k: 'vis';
  /** The tab is visible. */
  v: boolean;
}

/** CSSOM change of a recorded stylesheet (`insertRule`, `deleteRule`). */
export interface ReplayCssRecord extends RecordBase {
  k: 'css';
  /** The `<style>`/`<link>` element owning the sheet. */
  id: number;
  add?: [string, number];
  del?: number;
}

/** Keyboard focus moved to an element (null: focus left the page's elements). */
export interface ReplayFocusRecord extends RecordBase {
  k: 'focus';
  id: number | null;
}

/** The adopted stylesheets of the document or of a shadow root changed. */
export interface ReplayAdoptRecord extends RecordBase {
  k: 'adopt';
  id: number;
  ss: string[];
}

export interface ReplayLogRecord extends RecordBase {
  k: 'log';
  l: 'warn' | 'error';
  m: string;
}

export type ReplayRecord =
  | ReplayMetaRecord
  | ReplayFullRecord
  | ReplayMutationRecord
  | ReplayMoveRecord
  | ReplayClickRecord
  | ReplayDeadClickRecord
  | ReplayScrollRecord
  | ReplayInputRecord
  | ReplayViewportRecord
  | ReplayVisibilityRecord
  | ReplayCssRecord
  | ReplayFocusRecord
  | ReplayAdoptRecord
  | ReplayLogRecord;

export type ReplayRecordKind = ReplayRecord['k'];
export const REPLAY_RECORD_KINDS: readonly ReplayRecordKind[] = ['meta', 'full', 'mut', 'move', 'click', 'dead', 'scroll', 'input', 'vp', 'vis', 'css', 'focus', 'adopt', 'log'];

/** Records that count as user activity (the player skips the gaps between them). */
export const REPLAY_ACTIVE_KINDS: ReadonlySet<ReplayRecordKind> = new Set(['move', 'click', 'dead', 'scroll', 'input', 'vp', 'focus', 'full']);

/** One request to the intake: consecutive records of one view of one page (tab or page load). */
export interface ReplaySegmentEnvelope {
  v: 1;
  /** RUM session id. */
  session: string;
  /** RUM view id. */
  view: string;
  /** Recorder instance (one per page load), so that tabs of one session never mix. */
  page: string;
  /** Segment number within the page. */
  seq: number;
  from: number;
  to: number;
  /** View URL (query secrets redacted by the SDK). */
  url?: string;
  /** View name set by the application (`OpsvornRum.startView(name)`), used as the heatmap route. */
  name?: string;
  /** Viewport size when the segment was sent. */
  w?: number;
  h?: number;
  privacy?: ReplayPrivacy;
  sdk?: string;
  /** Client clock when the segment was sent, used to correct clock skew. */
  sent_at?: number;
  records: ReplayRecord[];
}

// ---------------------------------------------------------------- privacy helpers

/** Luhn checksum of a digit string. */
export function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

const CARD_RE = /\b(?:\d[ -]?){12,18}\d\b/g;

/** Replaces payment card numbers (13-19 digits passing the Luhn check) with asterisks. */
export function scrubCardNumbers(s: string): string {
  if (s.length < 13) return s;
  return s.replace(CARD_RE, (m) => {
    const digits = m.replace(/\D/g, '');
    return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? m.replace(/\d/g, '*') : m;
  });
}

/** Text under the `mask` level: every non-space character becomes "x", so the layout is kept. */
export function maskText(s: string): string {
  return s.replace(/\S/g, 'x');
}

// ---------------------------------------------------------------- API

export interface ReplaySessionSummary {
  appId: string;
  appName: string;
  sessionId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  /** Still receiving segments. */
  live: boolean;
  segmentCount: number;
  /** Stored (compressed) size. */
  bytes: number;
  recordCount: number;
  viewCount: number;
  clickCount: number;
  deadClickCount: number;
  rageClickCount: number;
  inputCount: number;
  consoleErrorCount: number;
  firstUrl: string | null;
  viewport: { w: number; h: number } | null;
  privacy: ReplayPrivacy;
  browser: string | null;
  os: string | null;
  device: string | null;
  country: string | null;
  sdkVersion: string | null;
  /** From the RUM session, when it was received. */
  user: { id: string | null; name: string | null; email: string | null };
  errorCount: number;
  frustrationCount: number;
  env: string | null;
  version: string | null;
}

/** RUM and recorder counts can describe the same signals; use the larger count, never add them. */
export function replaySignalCounts(r: Pick<ReplaySessionSummary, 'errorCount' | 'consoleErrorCount' | 'frustrationCount' | 'deadClickCount' | 'rageClickCount'>) {
  return {
    errors: Math.max(r.errorCount, r.consoleErrorCount),
    frustration: Math.max(r.frustrationCount, r.deadClickCount + r.rageClickCount),
  };
}

export const REPLAY_SESSION_SORTS = ['recent', 'oldest', 'duration', 'errors', 'frustration', 'activity'] as const;
export type ReplaySessionSort = (typeof REPLAY_SESSION_SORTS)[number];

export interface ReplaySessionStats {
  sessions: number;
  withErrors: number;
  frustrated: number;
  avgDurationMs: number;
  bytes: number;
}

export interface ReplaySessionList {
  replays: ReplaySessionSummary[];
  total: number;
  stats: ReplaySessionStats;
}

export interface ReplaySegmentInfo {
  page: string;
  seq: number;
  viewId: string;
  url: string | null;
  route: string | null;
  from: string;
  to: string;
  records: number;
  bytes: number;
  rawBytes: number;
  hasFull: boolean;
}

export interface ReplaySessionDetail {
  replay: ReplaySessionSummary;
  segments: ReplaySegmentInfo[];
}

/** A stored segment with its records, as returned to the player. */
export interface ReplaySegmentData {
  page: string;
  seq: number;
  viewId: string;
  url: string | null;
  from: number;
  to: number;
  records: ReplayRecord[];
}

export interface ReplaySegmentsResponse {
  segments: ReplaySegmentData[];
  /** Cursor for the next page, null when complete. */
  next: string | null;
}

/** Session id → replay, for the RUM pages' Play buttons. */
export interface ReplayLookup {
  replays: Record<string, { appId: string; startedAt: string; endedAt: string; durationMs: number }>;
}

export interface ReplayHeatmapPoint {
  /** Page position. */
  x: number;
  y: number;
  /** Viewport width of the recording. */
  vw: number;
  kind: 'click' | 'dead' | 'rage';
  target: string | null;
}

export interface ReplayHeatmapTarget {
  target: string;
  clicks: number;
  dead: number;
  rage: number;
}

export interface ReplayHeatmap {
  appId: string;
  route: string;
  device: string | null;
  points: ReplayHeatmapPoint[];
  targets: ReplayHeatmapTarget[];
  /** Share of view visits whose deepest scroll reached each tenth of the page (0-100% in 10 steps). */
  scrollReach: number[];
  sessions: number;
  /**
   * A recent recorded visit to draw the clicks on: the records of a segment starting with a full
   * snapshot, replayed up to `at` (before the first scroll, so that the page is at its top).
   */
  background: { records: ReplayRecord[]; at: number; width: number; height: number; url: string | null; sessionId: string; takenAt: string } | null;
}

export interface ReplayHeatmapView {
  route: string;
  clicks: number;
  deadClicks: number;
  rageClicks: number;
  sessions: number;
}

export interface ReplaySettings {
  appId: string;
  appName: string;
  enabled: boolean;
  /** Upper bound on the share of RUM sessions recorded (percent), applied by the intake. */
  sampleRate: number;
  /** The intake masks segments recorded with a weaker level. */
  minPrivacy: ReplayPrivacy;
  updatedAt: string | null;
  /** Last 30 days. */
  usage: { sessions: number; segments: number; bytes: number };
}

export interface ReplaySettingsInput {
  enabled?: boolean;
  sampleRate?: number;
  minPrivacy?: ReplayPrivacy;
}

/** Web route of the replay of a session, optionally starting at an epoch-ms timestamp. */
export function replayHref(sessionId: string, opts: { appId?: string; at?: number | string | null; viewId?: string | null } = {}): string {
  const q = new URLSearchParams();
  if (opts.appId) q.set('app', opts.appId);
  if (opts.at !== undefined && opts.at !== null) {
    const t = typeof opts.at === 'number' ? opts.at : Date.parse(opts.at);
    if (Number.isFinite(t)) q.set('at', String(Math.round(t)));
  }
  if (opts.viewId) q.set('view', opts.viewId);
  const qs = q.toString();
  return `/rum/replay/${encodeURIComponent(sessionId)}${qs ? `?${qs}` : ''}`;
}
