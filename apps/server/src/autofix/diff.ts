// Line diffs for fix sessions: Myers' algorithm over lines, unified diffs in git format, and a
// strict patch applier (context must match exactly; a hunk may move when the base changed above it,
// like `patch` without fuzz).

export class PatchError extends Error {}

/** Splits text into lines that keep their "\n" (the last one may lack it). */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

export interface DiffOp {
  op: ' ' | '-' | '+';
  line: string;
}

const MAX_EDITS = 2000;

/** Shortest edit script between two line arrays. */
export function diffLines(a: string[], b: string[]): DiffOp[] {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let post = 0;
  while (post < a.length - pre && post < b.length - pre && a[a.length - 1 - post] === b[b.length - 1 - post]) post++;
  const out: DiffOp[] = a.slice(0, pre).map((line) => ({ op: ' ', line }));
  out.push(...myers(a.slice(pre, a.length - post), b.slice(pre, b.length - post)));
  for (let i = a.length - post; i < a.length; i++) out.push({ op: ' ', line: a[i]! });
  return out;
}

function myers(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (!n) return b.map((line) => ({ op: '+', line }));
  if (!m) return a.map((line) => ({ op: '-', line }));
  const max = n + m;
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] is V before round d, restricted to diagonals -d-1..d+1.
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, MAX_EDITS) && found < 0; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
  }
  // Too different to diff line by line: replace the whole middle.
  if (found < 0) return [...a.map((line) => ({ op: '-' as const, line })), ...b.map((line) => ({ op: '+' as const, line }))];
  const ops: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d >= 0; d--) {
    const prev = trace[d]!;
    const at = (k: number) => prev[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ op: ' ', line: a[x - 1]! });
      x--;
      y--;
    }
    if (d > 0) {
      if (x === prevX) ops.push({ op: '+', line: b[y - 1]! });
      else ops.push({ op: '-', line: a[x - 1]! });
    }
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffOp[];
}

/** Groups an edit script into hunks with `context` unchanged lines around each change. */
export function toHunks(ops: DiffOp[], context = 3): Hunk[] {
  const ranges: Array<[number, number]> = [];
  ops.forEach((o, i) => {
    if (o.op === ' ') return;
    const lo = Math.max(0, i - context);
    const hi = Math.min(ops.length - 1, i + context);
    const last = ranges[ranges.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else ranges.push([lo, hi]);
  });
  const oldAt: number[] = [];
  const newAt: number[] = [];
  let o = 1;
  let n = 1;
  for (const op of ops) {
    oldAt.push(o);
    newAt.push(n);
    if (op.op !== '+') o++;
    if (op.op !== '-') n++;
  }
  return ranges.map(([lo, hi]) => {
    const lines = ops.slice(lo, hi + 1);
    const oldLines = lines.filter((l) => l.op !== '+').length;
    const newLines = lines.filter((l) => l.op !== '-').length;
    // As git does, an empty side starts at the line before the hunk.
    return { oldStart: oldLines ? oldAt[lo]! : oldAt[lo]! - 1, oldLines, newStart: newLines ? newAt[lo]! : newAt[lo]! - 1, newLines, lines };
  });
}

const NO_EOL = '\\ No newline at end of file';

function hunkText(h: Hunk): string {
  let out = `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n`;
  for (const l of h.lines) {
    out += l.op + l.line;
    if (!l.line.endsWith('\n')) out += `\n${NO_EOL}\n`;
  }
  return out;
}

/** A git-style unified diff of one file (before null: added; after null: deleted). */
export function unifiedDiff(path: string, before: string | null, after: string | null, context = 3): string {
  const hunks = toHunks(diffLines(splitLines(before ?? ''), splitLines(after ?? '')), context);
  if (!hunks.length) return '';
  let head = `diff --git a/${path} b/${path}\n`;
  if (before === null) head += 'new file mode 100644\n';
  if (after === null) head += 'deleted file mode 100644\n';
  head += `--- ${before === null ? '/dev/null' : `a/${path}`}\n+++ ${after === null ? '/dev/null' : `b/${path}`}\n`;
  return head + hunks.map(hunkText).join('');
}

export function countChanges(before: string | null, after: string | null): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const op of diffLines(splitLines(before ?? ''), splitLines(after ?? ''))) {
    if (op.op === '+') additions++;
    else if (op.op === '-') deletions++;
  }
  return { additions, deletions };
}

/** The lines a diff adds (without the leading "+"). */
export function addedLines(diff: string): string[] {
  return diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++ '))
    .map((l) => l.slice(1));
}

// ---------------------------------------------------------------- parsing and applying

export interface FilePatch {
  oldPath: string | null;
  newPath: string | null;
  hunks: Hunk[];
}

const headerPath = (p: string) => (p.trim() === '/dev/null' ? null : p.replace(/\t.*$/, '').replace(/^[ab]\//, '').trim());

/** Parses a (multi-file) unified diff. */
export function parseUnifiedDiff(diff: string): FilePatch[] {
  const files: FilePatch[] = [];
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  let cur: FilePatch | null = null;
  let hunk: Hunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (hunk && (oldLeft > 0 || newLeft > 0)) {
      if (line === NO_EOL) continue;
      // A blank line inside a hunk is an unchanged empty line whose leading space was trimmed.
      const tag = line === '' ? ' ' : line[0];
      if (tag !== ' ' && tag !== '-' && tag !== '+') throw new PatchError(`Malformed hunk line ${i + 1}: ${line.slice(0, 80)}`);
      const text = line.slice(1) + (lines[i + 1] === NO_EOL ? '' : '\n');
      hunk.lines.push({ op: tag, line: text });
      if (tag !== '+') oldLeft--;
      if (tag !== '-') newLeft--;
      if (oldLeft < 0 || newLeft < 0) throw new PatchError(`Hunk longer than its header near line ${i + 1}`);
      continue;
    }
    if (line === NO_EOL) continue;
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
      cur = { oldPath: m ? m[1]! : null, newPath: m ? m[2]! : null, hunks: [] };
      files.push(cur);
      hunk = null;
      continue;
    }
    if (line.startsWith('--- ')) {
      if (!cur || cur.hunks.length) {
        cur = { oldPath: null, newPath: null, hunks: [] };
        files.push(cur);
      }
      cur.oldPath = headerPath(line.slice(4));
      hunk = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      if (!cur) throw new PatchError('"+++" without "---"');
      cur.newPath = headerPath(line.slice(4));
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      if (!cur) throw new PatchError('Hunk before a file header');
      hunk = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [] };
      oldLeft = hunk.oldLines;
      newLeft = hunk.newLines;
      cur.hunks.push(hunk);
    }
  }
  if (hunk && (oldLeft > 0 || newLeft > 0)) throw new PatchError('The diff ends in the middle of a hunk');
  return files.filter((f) => f.hunks.length || f.oldPath !== f.newPath);
}

const MAX_OFFSET = 200;

/** Applies one file's hunks; throws PatchError when the context does not match. */
export function applyHunks(original: string | null, hunks: Hunk[]): string {
  const src = splitLines(original ?? '');
  const out: string[] = [];
  let pos = 0;
  let shift = 0;
  hunks.forEach((h, idx) => {
    const old = h.lines.filter((l) => l.op !== '+').map((l) => l.line);
    const base = h.oldLines ? h.oldStart - 1 : h.oldStart;
    const want = Math.max(0, base + shift);
    const matches = (at: number) => at >= pos && at + old.length <= src.length && old.every((l, j) => src[at + j] === l);
    let at = -1;
    for (let d = 0; d <= MAX_OFFSET && at < 0; d++) {
      if (matches(want - d)) at = want - d;
      else if (d && matches(want + d)) at = want + d;
    }
    if (at < 0) throw new PatchError(`Hunk ${idx + 1} (line ${h.oldStart}) does not apply: the code there changed`);
    shift = at - base;
    out.push(...src.slice(pos, at));
    for (const l of h.lines) if (l.op !== '-') out.push(l.line);
    pos = at + old.length;
  });
  out.push(...src.slice(pos));
  return out.join('');
}

/** Applies a multi-file diff to file contents (null: the file does not exist) and returns the changed files. */
export function applyDiff(files: Map<string, string | null>, diff: string): Map<string, string | null> {
  const result = new Map<string, string | null>();
  const patches = parseUnifiedDiff(diff);
  if (!patches.length) throw new PatchError('The diff changes no file');
  for (const fp of patches) {
    const path = fp.oldPath ?? fp.newPath;
    if (!path) throw new PatchError('A file in the diff has no path');
    if (fp.oldPath !== null && files.get(fp.oldPath) == null) throw new PatchError(`${fp.oldPath} is not in the repository`);
    if (fp.oldPath === null && files.get(path) != null) throw new PatchError(`${path} already exists`);
    const current = fp.oldPath === null ? null : files.get(fp.oldPath)!;
    result.set(fp.newPath ?? path, fp.newPath === null ? null : applyHunks(current, fp.hunks));
  }
  return result;
}
