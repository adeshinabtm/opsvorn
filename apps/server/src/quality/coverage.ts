// Coverage reports: reads the common formats into lines per file, matches their paths with the files of
// the repository, merges the reports of a commit and works out the coverage of its changed lines.
import { parseXml, XmlError, type XmlNode } from '../telemetry/devtools/junit';
import type { CoverageTotals, FileCoverage, LineRanges, PatchCoverage } from '../shared/quality';

export const COVERAGE_FORMATS = ['LCOV', 'Cobertura', 'JaCoCo', 'Clover', 'Istanbul', 'coverage.py', 'Go', 'SimpleCov'] as const;
export type CoverageFormat = (typeof COVERAGE_FORMATS)[number];

/** Hits per line. */
export type Lines = Map<number, number>;
export type Report = Map<string, Lines>;

export class CoverageError extends Error {}

const MAX_LINE = 1_000_000;
const MAX_ELEMENTS = 4_000_000;

function hit(report: Report, path: string, line: number, hits: number): void {
  if (!path || !Number.isInteger(line) || line < 1 || line > MAX_LINE) return;
  let lines = report.get(path);
  if (!lines) report.set(path, (lines = new Map()));
  lines.set(line, Math.max(lines.get(line) ?? 0, Number.isFinite(hits) ? hits : 0));
}

function lcov(text: string): Report {
  const out: Report = new Map();
  let path = '';
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('SF:')) path = line.slice(3).trim();
    else if (line.startsWith('DA:')) {
      const [no, hits] = line.slice(3).split(',');
      hit(out, path, Number(no), Number(hits));
    } else if (line === 'end_of_record') path = '';
  }
  return out;
}

const walk = (node: XmlNode, visit: (n: XmlNode, parents: XmlNode[]) => void, parents: XmlNode[] = []): void => {
  for (const child of node.children) {
    visit(child, parents);
    walk(child, visit, [...parents, child]);
  }
};
const attr = (n: XmlNode, key: string) => n.attrs[key] ?? '';

function cobertura(root: XmlNode): Report {
  const out: Report = new Map();
  walk(root, (n, parents) => {
    if (n.name !== 'line' || parents.at(-1)?.name !== 'lines' || parents.at(-2)?.name !== 'class') return;
    hit(out, attr(parents.at(-2)!, 'filename'), Number(attr(n, 'number')), Number(attr(n, 'hits')));
  });
  return out;
}

function jacoco(root: XmlNode): Report {
  const out: Report = new Map();
  walk(root, (n, parents) => {
    if (n.name !== 'line' || parents.at(-1)?.name !== 'sourcefile') return;
    const pkg = parents.find((p) => p.name === 'package');
    const path = [pkg && attr(pkg, 'name'), attr(parents.at(-1)!, 'name')].filter(Boolean).join('/');
    hit(out, path, Number(attr(n, 'nr')), Number(attr(n, 'ci')));
  });
  return out;
}

function clover(root: XmlNode): Report {
  const out: Report = new Map();
  walk(root, (n, parents) => {
    const file = parents.at(-1);
    if (n.name !== 'line' || file?.name !== 'file') return;
    const type = attr(n, 'type');
    const hits = type === 'cond' ? Number(attr(n, 'truecount')) + Number(attr(n, 'falsecount')) : Number(attr(n, 'count'));
    hit(out, attr(file, 'path') || attr(file, 'name'), Number(attr(n, 'num')), hits);
  });
  return out;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function istanbul(doc: Json): Report {
  const out: Report = new Map();
  for (const [key, value] of Object.entries(doc)) {
    if (!isObject(value) || !isObject(value.statementMap) || !isObject(value.s)) continue;
    const path = typeof value.path === 'string' ? value.path : key;
    for (const [id, loc] of Object.entries(value.statementMap)) {
      const line = isObject(loc) && isObject(loc.start) ? Number(loc.start.line) : NaN;
      hit(out, path, line, Number(value.s[id] ?? 0));
    }
  }
  return out;
}

function coveragePy(doc: Json): Report {
  const out: Report = new Map();
  for (const [path, value] of Object.entries(doc.files as Json)) {
    if (!isObject(value)) continue;
    for (const [key, hits] of [
      ['missing_lines', 0],
      ['executed_lines', 1],
    ] as const) {
      for (const line of Array.isArray(value[key]) ? (value[key] as unknown[]) : []) hit(out, path, Number(line), hits);
    }
  }
  return out;
}

function simplecov(doc: Json): Report {
  const out: Report = new Map();
  const suites = isObject(doc.coverage) ? [doc] : Object.values(doc).filter(isObject);
  for (const suite of suites) {
    if (!isObject(suite.coverage)) continue;
    for (const [path, value] of Object.entries(suite.coverage)) {
      const lines = Array.isArray(value) ? value : isObject(value) && Array.isArray(value.lines) ? value.lines : [];
      lines.forEach((hits, i) => {
        if (typeof hits === 'number') hit(out, path, i + 1, hits);
      });
    }
  }
  return out;
}

/** `file.go:10.2,12.16 2 1`: a block from line 10 to 12 that ran once. */
const GO_LINE = /^(.+):(\d+)\.\d+,(\d+)\.\d+ \d+ (\d+)$/;

function goProfile(text: string): Report {
  const out: Report = new Map();
  for (const line of text.split('\n')) {
    const m = GO_LINE.exec(line.trim());
    if (!m) continue;
    const to = Math.min(Number(m[3]), Number(m[2]) + 10_000);
    for (let n = Number(m[2]); n <= to; n++) hit(out, m[1]!, n, Number(m[4]));
  }
  return out;
}

/** Cobertura and JaCoCo name their document type. One that only points to a file elsewhere is harmless; one with own entities stays and is refused. */
function withoutDoctype(xml: string): string {
  const at = xml.slice(0, 8192).search(/<!DOCTYPE/i);
  const end = at < 0 ? -1 : xml.indexOf('>', at);
  if (end < 0 || xml.slice(at, end).includes('[')) return xml;
  return xml.slice(0, at) + xml.slice(end + 1);
}

/** Reads a report; the format is recognized from its content. */
export function parseCoverage(text: string): { format: CoverageFormat; report: Report } {
  const body = text.replace(/^\uFEFF/, '');
  const start = body.trimStart();
  if (!start) throw new CoverageError('The report is empty');
  const done = (format: CoverageFormat, report: Report) => {
    if (!report.size) throw new CoverageError(`The report (${format}) lists no lines`);
    return { format, report };
  };
  if (start.startsWith('mode:')) return done('Go', goProfile(body));
  if (start.startsWith('<')) {
    let doc: XmlNode;
    try {
      doc = parseXml(withoutDoctype(body), MAX_ELEMENTS);
    } catch (err) {
      if (err instanceof XmlError) throw new CoverageError(`Not valid XML: ${err.message}`);
      throw err;
    }
    const root = doc.children.find((c) => c.name === 'coverage' || c.name === 'report');
    if (root?.name === 'report') return done('JaCoCo', jacoco(doc));
    if (root?.children.some((c) => c.name === 'project')) return done('Clover', clover(doc));
    if (root) return done('Cobertura', cobertura(doc));
    throw new CoverageError('Not a coverage report: expected Cobertura, JaCoCo or Clover XML');
  }
  if (start.startsWith('{')) {
    let doc: unknown;
    try {
      doc = JSON.parse(body);
    } catch {
      throw new CoverageError('Not valid JSON');
    }
    if (!isObject(doc)) throw new CoverageError('Not a coverage report');
    if (isObject(doc.files)) return done('coverage.py', coveragePy(doc));
    const values = Object.values(doc);
    if (values.some((v) => isObject(v) && isObject(v.statementMap))) return done('Istanbul', istanbul(doc));
    if (isObject(doc.coverage) || values.some((v) => isObject(v) && isObject(v.coverage))) return done('SimpleCov', simplecov(doc));
    throw new CoverageError('Unknown JSON report: expected Istanbul, coverage.py or SimpleCov');
  }
  if (/^(TN:|SF:)/m.test(start)) return done('LCOV', lcov(body));
  throw new CoverageError(`Unknown coverage format. Supported: ${COVERAGE_FORMATS.join(', ')}`);
}

const cleanPath = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/{2,}/g, '/');

/**
 * Finds the file of the repository a report means: reports name files by absolute path, by package or
 * relative to some directory. Null for files that aren't part of the repository.
 */
export function pathResolver(files: string[] | null): (path: string) => string | null {
  if (!files?.length) return (p) => cleanPath(p).replace(/^\/+/, '');
  const known = new Set(files.map(cleanPath));
  const byName = new Map<string, string[][]>();
  for (const f of known) {
    const parts = f.split('/');
    const name = parts.at(-1)!;
    byName.set(name, [...(byName.get(name) ?? []), parts]);
  }
  return (path) => {
    const clean = cleanPath(path);
    if (known.has(clean)) return clean;
    const parts = clean.split('/').filter(Boolean);
    let best: { n: number; path: string | null } = { n: 0, path: null };
    // The same ending: all of either path, or a folder and the file when the code was built in another place.
    for (const candidate of byName.get(parts.at(-1) ?? '') ?? []) {
      let n = 0;
      while (n < parts.length && n < candidate.length && parts[parts.length - 1 - n] === candidate[candidate.length - 1 - n]) n++;
      if (n < 2 && n < parts.length && n < candidate.length) continue;
      // Two files that fit equally well: naming the wrong one would be worse than leaving it out.
      if (n === best.n) best = { n, path: null };
      else if (n > best.n) best = { n, path: candidate.join('/') };
    }
    return best.path;
  };
}

export function toRanges(lines: Iterable<number>): LineRanges {
  const out: LineRanges = [];
  for (const n of [...lines].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last && n <= last[1] + 1) last[1] = Math.max(last[1], n);
    else out.push([n, n]);
  }
  return out;
}

function* linesOf(ranges: LineRanges): Generator<number> {
  for (const [from, to] of ranges) for (let n = from; n <= to; n++) yield n;
}

const count = (ranges: LineRanges) => ranges.reduce((n, [from, to]) => n + to - from + 1, 0);

export function toFiles(report: Report, resolve: (path: string) => string | null): { files: FileCoverage[]; ignored: number } {
  const merged = new Map<string, Lines>();
  let ignored = 0;
  for (const [path, lines] of report) {
    const file = resolve(path);
    if (!file) {
      ignored++;
      continue;
    }
    const into = merged.get(file);
    if (!into) merged.set(file, new Map(lines));
    else for (const [n, hits] of lines) into.set(n, Math.max(into.get(n) ?? 0, hits));
  }
  const files = [...merged].map(([path, lines]) => {
    const covered: number[] = [];
    const missed: number[] = [];
    for (const [n, hits] of lines) (hits > 0 ? covered : missed).push(n);
    return { path, covered: toRanges(covered), missed: toRanges(missed) };
  });
  return { files: files.sort((a, b) => a.path.localeCompare(b.path)), ignored };
}

/** A line that any report ran is covered. */
export function mergeFiles(...lists: FileCoverage[][]): FileCoverage[] {
  const byPath = new Map<string, FileCoverage[]>();
  for (const f of lists.flat()) byPath.set(f.path, [...(byPath.get(f.path) ?? []), f]);
  return [...byPath]
    .map(([path, same]) => {
      if (same.length === 1) return same[0]!;
      const covered = new Set(same.flatMap((f) => [...linesOf(f.covered)]));
      const missed = new Set(same.flatMap((f) => [...linesOf(f.missed)]).filter((n) => !covered.has(n)));
      return { path, covered: toRanges(covered), missed: toRanges(missed) };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

export const fileTotals = (f: FileCoverage): CoverageTotals => ({ lines: count(f.covered) + count(f.missed), covered: count(f.covered) });

export function totals(files: FileCoverage[]): CoverageTotals {
  const out = { lines: 0, covered: 0 };
  for (const f of files) {
    const t = fileTotals(f);
    out.lines += t.lines;
    out.covered += t.covered;
  }
  return out;
}

function within(ranges: LineRanges, changed: Set<number>): number[] {
  const out: number[] = [];
  for (const n of linesOf(ranges)) if (changed.has(n)) out.push(n);
  return out;
}

/** Coverage of the changed lines. Files without any coverage data (docs, configuration) don't count. */
export function patchCoverage(files: FileCoverage[], changes: Record<string, LineRanges>): PatchCoverage {
  const out: PatchCoverage = { lines: 0, covered: 0, files: [] };
  for (const f of files) {
    const ranges = changes[f.path];
    if (!ranges?.length) continue;
    const changed = new Set(linesOf(ranges));
    const covered = within(f.covered, changed).length;
    const missed = within(f.missed, changed);
    if (!covered && !missed.length) continue;
    out.lines += covered + missed.length;
    out.covered += covered;
    out.files.push({ path: f.path, lines: covered + missed.length, covered, missed: toRanges(missed) });
  }
  out.files.sort((a, b) => b.lines - b.covered - (a.lines - a.covered) || a.path.localeCompare(b.path));
  return out;
}
