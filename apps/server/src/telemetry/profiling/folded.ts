// Collapsed-stack ("folded") profiles: one "frame;frame;frame value" line per stack, as produced by
// Brendan Gregg's stackcollapse scripts, py-spy, rbspy and Pyroscope's `format=folded`/`lines`.
import { HttpError } from '../../lib/util';
import { capStacks, PPROF_LIMITS } from './pprof';
import type { DecodedUpload, LocalFrame } from './types';

export interface FoldedOptions {
  type: string;
  unit: string;
  /** Multiplier for the values (e.g. 1e9 / sampleRate to turn sample counts into nanoseconds). */
  scale: number;
  /** Pyroscope `format=lines`: every line is one sample (no trailing value). */
  lines?: boolean;
}

// "name (path/to/file.py:42)" as written by py-spy and Pyroscope's Python/Ruby integrations.
const FRAME_FILE_RE = /^(.+?)\s+\(([^()]+?)(?::(\d+))?\)$/;

function parseFrame(raw: string): LocalFrame {
  const m = FRAME_FILE_RE.exec(raw);
  if (m && (m[3] || /[/\\]|\.\w{1,6}$/.test(m[2]!))) return { name: m[1]!.slice(0, 1000), file: m[2]!.slice(0, 500), line: 0 };
  return { name: raw.slice(0, 1000), file: '', line: 0 };
}

/** Parses folded stacks. Invalid lines are counted, not fatal; an input without any stack is a 400. */
export function parseFolded(text: string, opts: FoldedOptions): DecodedUpload & { invalidLines: number } {
  const frames: LocalFrame[] = [];
  const frameIdx = new Map<string, number>();
  const stacks: number[][] = [];
  const stackIdx = new Map<string, number>();
  const values: number[] = [];
  let samples = 0;
  let invalid = 0;
  let deep = 0;
  const frameOf = (raw: string) => {
    let i = frameIdx.get(raw);
    if (i === undefined) {
      i = frames.length;
      frames.push(parseFrame(raw));
      frameIdx.set(raw, i);
    }
    return i;
  };
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    let line = text.slice(start, end);
    start = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    let stackPart = line;
    let value = 1;
    if (!opts.lines) {
      const sp = Math.max(line.lastIndexOf(' '), line.lastIndexOf('\t'));
      if (sp <= 0) {
        invalid++;
        continue;
      }
      value = Number(line.slice(sp + 1));
      stackPart = line.slice(0, sp).trimEnd();
      if (!Number.isFinite(value) || value < 0) {
        invalid++;
        continue;
      }
      if (value === 0) continue;
    }
    const key = stackPart;
    let s = stackIdx.get(key);
    if (s === undefined) {
      let path = stackPart
        .split(';')
        .map((f) => f.trim())
        .filter(Boolean)
        .map(frameOf);
      if (!path.length) {
        invalid++;
        continue;
      }
      if (path.length > PPROF_LIMITS.depth) {
        deep++;
        path = [frameOf('[truncated]'), ...path.slice(path.length - PPROF_LIMITS.depth + 1)];
      }
      s = stacks.length;
      stacks.push(path);
      stackIdx.set(key, s);
      values.push(0);
    }
    values[s] += value * opts.scale;
    samples++;
  }
  if (!stacks.length) throw new HttpError(400, invalid ? `No valid folded stacks (${invalid} invalid lines; expected "frame;frame;frame <value>")` : 'Empty profile');
  const upload: DecodedUpload & { invalidLines: number } = {
    frames,
    stacks,
    profiles: [{ type: opts.type, unit: opts.unit, period: 0, values, samples }],
    spanGroups: [],
    startMs: null,
    durationMs: null,
    skippedTypes: [],
    warnings: [],
    invalidLines: invalid,
  };
  if (deep) upload.warnings.push(`${deep} stacks deeper than ${PPROF_LIMITS.depth} frames were truncated`);
  if (invalid) upload.warnings.push(`${invalid} invalid lines were skipped`);
  capStacks(upload, PPROF_LIMITS.stacks);
  return upload;
}
