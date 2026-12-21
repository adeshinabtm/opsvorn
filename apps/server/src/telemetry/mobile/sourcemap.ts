// Source map v3 decoding (regular and indexed maps) for JavaScript and React Native stack frames:
// base64 VLQ mappings, original positions, names and code context from `sourcesContent`.

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64_INDEX[B64.charCodeAt(i)] = i;

export class SourceMapError extends Error {}

/** Decodes the base64 VLQ values of one mapping segment ("AAgBC" -> [0, 0, 16, 1]). */
export function decodeVlq(segment: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (let i = 0; i < segment.length; i++) {
    const c = segment.charCodeAt(i);
    const digit = c < 128 ? B64_INDEX[c]! : -1;
    if (digit < 0) throw new SourceMapError(`Invalid base64 VLQ character "${segment[i]}"`);
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) {
      shift += 5;
      if (shift > 50) throw new SourceMapError('VLQ value too large');
      continue;
    }
    out.push(value % 2 === 1 ? -(value - 1) / 2 : value / 2);
    value = 0;
    shift = 0;
  }
  if (shift) throw new SourceMapError('Truncated VLQ value');
  return out;
}

/** Encodes values as base64 VLQ (tests and fixtures). */
export function encodeVlq(values: number[]): string {
  let out = '';
  for (const v of values) {
    let n = v < 0 ? -v * 2 + 1 : v * 2;
    do {
      let digit = n % 32;
      n = Math.floor(n / 32);
      if (n > 0) digit |= 32;
      out += B64[digit];
    } while (n > 0);
  }
  return out;
}

export interface OriginalPosition {
  source: string | null;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
  name: string | null;
  /** Lines around the position when the map embeds its sources. */
  context?: CodeContext;
}

export interface CodeContext {
  startLine: number;
  pre: string[];
  line: string;
  post: string[];
}

interface RawMap {
  version?: number;
  file?: string;
  sourceRoot?: string;
  sources?: Array<string | null>;
  sourcesContent?: Array<string | null>;
  names?: string[];
  mappings?: string;
  sections?: Array<{ offset?: { line?: number; column?: number }; map?: RawMap; url?: string }>;
}

/**
 * One decoded line: generated columns with their original positions, sorted by column. The columns
 * are [genCol, source, line, col, name] (-1 where a segment has no original position or name).
 */
type DecodedLine = Int32Array;

const CONTEXT_LINES = 3;
const MAX_CONTEXT_CHARS = 300;

/** A parsed source map. Lines are decoded on first use, so huge maps stay cheap to load. */
export class SourceMap {
  readonly file: string | null;
  readonly sources: string[];
  private readonly contents: Array<string | null>;
  private readonly names: string[];
  private readonly lineStarts: number[] = [];
  private readonly mappings: string;
  private readonly decoded = new Map<number, DecodedLine>();
  private readonly splitContents = new Map<number, string[]>();
  /** State carried across lines (VLQ fields other than the column are relative to the previous segment). */
  private checkpoints: Array<{ line: number; src: number; srcLine: number; srcCol: number; name: number }> = [];
  private readonly sections: Array<{ line: number; column: number; map: SourceMap }> | null;

  constructor(raw: RawMap | string) {
    const map: RawMap = typeof raw === 'string' ? parseJson(raw) : raw;
    if (!map || typeof map !== 'object') throw new SourceMapError('A source map must be a JSON object');
    if (map.version !== undefined && Number(map.version) !== 3) throw new SourceMapError(`Unsupported source map version ${map.version}`);
    this.file = typeof map.file === 'string' ? map.file : null;
    if (Array.isArray(map.sections)) {
      this.sections = map.sections
        .filter((s) => s && s.map && typeof s.map === 'object')
        .map((s) => ({ line: Number(s.offset?.line ?? 0), column: Number(s.offset?.column ?? 0), map: new SourceMap(s.map!) }))
        .sort((a, b) => a.line - b.line || a.column - b.column);
      this.sources = this.sections.flatMap((s) => s.map.sources);
      this.contents = [];
      this.names = [];
      this.mappings = '';
      return;
    }
    this.sections = null;
    if (typeof map.mappings !== 'string') throw new SourceMapError('The source map has no "mappings"');
    const root = typeof map.sourceRoot === 'string' && map.sourceRoot ? map.sourceRoot.replace(/\/?$/, '/') : '';
    this.sources = (Array.isArray(map.sources) ? map.sources : []).map((s) => (s == null ? '' : root && !/^[a-z]+:\/\//i.test(s) && !s.startsWith('/') ? root + s : s));
    this.contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
    this.names = Array.isArray(map.names) ? map.names.map(String) : [];
    this.mappings = map.mappings;
    this.lineStarts.push(0);
    for (let i = 0; i < this.mappings.length; i++) if (this.mappings.charCodeAt(i) === 59 /* ; */) this.lineStarts.push(i + 1);
  }

  get hasSourcesContent(): boolean {
    return this.sections ? this.sections.some((s) => s.map.hasSourcesContent) : this.contents.some((c) => typeof c === 'string');
  }

  get nameCount(): number {
    return this.sections ? this.sections.reduce((n, s) => n + s.map.nameCount, 0) : this.names.length;
  }

  /** Number of generated lines with mappings. */
  get lineCount(): number {
    return this.sections ? this.sections.reduce((n, s) => Math.max(n, s.line + s.map.lineCount), 0) : this.lineStarts.length;
  }

  /**
   * The original position of a generated position (`line` and `column` 1-based, as in stack
   * traces). Returns null when the position is not mapped.
   */
  lookup(line: number, column: number, withContext = true): OriginalPosition | null {
    if (!(line >= 1) || !(column >= 1)) return null;
    if (this.sections) {
      const l0 = line - 1;
      const c0 = column - 1;
      let pick: { line: number; column: number; map: SourceMap } | null = null;
      for (const s of this.sections) {
        if (s.line < l0 || (s.line === l0 && s.column <= c0)) pick = s;
        else break;
      }
      if (!pick) return null;
      const innerLine = l0 - pick.line;
      const innerCol = innerLine === 0 ? c0 - pick.column : c0;
      return pick.map.lookup(innerLine + 1, innerCol + 1, withContext);
    }
    const decoded = this.decodeLine(line - 1);
    if (!decoded || !decoded.length) return null;
    const col = column - 1;
    // Last segment starting at or before the column.
    let lo = 0;
    let hi = decoded.length / 5 - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (decoded[mid * 5]! <= col) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (found < 0) found = 0;
    const src = decoded[found * 5 + 1]!;
    if (src < 0) return null;
    const pos: OriginalPosition = {
      source: this.sources[src] || null,
      line: decoded[found * 5 + 2]! + 1,
      column: decoded[found * 5 + 3]! + 1,
      name: decoded[found * 5 + 4]! >= 0 ? (this.names[decoded[found * 5 + 4]!] ?? null) : null,
    };
    if (withContext) {
      const context = this.contextFor(src, pos.line);
      if (context) pos.context = context;
    }
    return pos;
  }

  private contextFor(src: number, line: number): CodeContext | null {
    let lines = this.splitContents.get(src);
    if (!lines) {
      const content = this.contents[src];
      if (typeof content !== 'string') return null;
      lines = content.split(/\r?\n/);
      if (this.splitContents.size > 64) this.splitContents.clear();
      this.splitContents.set(src, lines);
    }
    const i = line - 1;
    if (i < 0 || i >= lines.length) return null;
    const clip = (s: string) => (s.length > MAX_CONTEXT_CHARS ? `${s.slice(0, MAX_CONTEXT_CHARS)}…` : s);
    const start = Math.max(0, i - CONTEXT_LINES);
    return {
      startLine: start + 1,
      pre: lines.slice(start, i).map(clip),
      line: clip(lines[i]!),
      post: lines.slice(i + 1, i + 1 + CONTEXT_LINES).map(clip),
    };
  }

  private decodeLine(target: number): DecodedLine | null {
    if (target < 0 || target >= this.lineStarts.length) return null;
    const hit = this.decoded.get(target);
    if (hit) return hit;
    // Resume from the closest checkpoint at or before the target line.
    let state = { line: 0, src: 0, srcLine: 0, srcCol: 0, name: 0 };
    for (let i = this.checkpoints.length - 1; i >= 0; i--) {
      if (this.checkpoints[i]!.line <= target) {
        state = { ...this.checkpoints[i]! };
        break;
      }
    }
    let result: DecodedLine | null = null;
    for (let l = state.line; l <= target; l++) {
      if (l % 256 === 0 && !this.checkpoints.some((c) => c.line === l)) {
        this.checkpoints.push({ ...state, line: l });
        this.checkpoints.sort((a, b) => a.line - b.line);
      }
      const start = this.lineStarts[l]!;
      const end = l + 1 < this.lineStarts.length ? this.lineStarts[l + 1]! - 1 : this.mappings.length;
      const text = this.mappings.slice(start, end);
      const segs: number[] = [];
      let genCol = 0;
      if (text) {
        for (const seg of text.split(',')) {
          if (!seg) continue;
          const v = decodeVlq(seg);
          if (!v.length) continue;
          genCol += v[0]!;
          if (v.length >= 4) {
            state.src += v[1]!;
            state.srcLine += v[2]!;
            state.srcCol += v[3]!;
            let name = -1;
            if (v.length >= 5) {
              state.name += v[4]!;
              name = state.name;
            }
            segs.push(genCol, state.src, state.srcLine, state.srcCol, name);
          } else segs.push(genCol, -1, -1, -1, -1);
        }
      }
      if (l === target) {
        // Segments are usually sorted already; sort defensively by generated column.
        const rowsOf: number[][] = [];
        for (let i = 0; i < segs.length; i += 5) rowsOf.push(segs.slice(i, i + 5));
        rowsOf.sort((a, b) => a[0]! - b[0]!);
        result = Int32Array.from(rowsOf.flat());
      }
    }
    if (this.decoded.size > 4096) this.decoded.clear();
    if (result) this.decoded.set(target, result);
    return result;
  }
}

function parseJson(text: string): RawMap {
  // Some servers prefix maps with an XSSI guard.
  const body = text.replace(/^\)\]\}'[^\n]*\n/, '');
  try {
    return JSON.parse(body) as RawMap;
  } catch {
    throw new SourceMapError('The source map is not valid JSON');
  }
}

/** Quick validation of an uploaded source map, with a summary for the symbol file list. */
export function inspectSourceMap(text: string): { sources: number; names: number; lines: number; hasSourcesContent: boolean; file: string | null } {
  const map = new SourceMap(text);
  return { sources: map.sources.length, names: map.nameCount, lines: map.lineCount, hasSourcesContent: map.hasSourcesContent, file: map.file };
}
