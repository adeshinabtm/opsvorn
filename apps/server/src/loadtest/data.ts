// CSV data files for parameterized load tests, and the cursors that hand rows to iterations.
import type { DataBinding, DataFile } from '../shared/loadtest';

export const MAX_DATA_BYTES = 1024 * 1024;
export const MAX_DATA_ROWS = 100_000;

/** RFC 4180 CSV: quoted fields, "" escapes, CRLF or LF. The first row names the columns. */
export function parseCsv(text: string): { columns: string[]; rows: Array<Record<string, string>> } {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  let i = 0;
  const src = text.replace(/^\uFEFF/, '');
  const delimiter = detectDelimiter(src);
  while (i < src.length) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      i++;
    } else if (c === delimiter) {
      record.push(field);
      field = '';
      i++;
    } else if (c === '\n' || c === '\r') {
      record.push(field);
      field = '';
      if (record.length > 1 || record[0] !== '') records.push(record);
      record = [];
      i += c === '\r' && src[i + 1] === '\n' ? 2 : 1;
    } else {
      field += c;
      i++;
    }
    if (records.length > MAX_DATA_ROWS + 1) break;
  }
  if (quoted) throw new Error('Unterminated quoted field');
  if (field !== '' || record.length) {
    record.push(field);
    if (record.length > 1 || record[0] !== '') records.push(record);
  }
  const [header, ...body] = records;
  if (!header) return { columns: [], rows: [] };
  const columns = header.map((h, idx) => h.trim() || `column${idx + 1}`);
  const rows = body.slice(0, MAX_DATA_ROWS).map((r) => Object.fromEntries(columns.map((col, idx) => [col, r[idx] ?? ''])));
  return { columns, rows };
}

function detectDelimiter(src: string): string {
  const firstLine = src.slice(0, src.search(/\r?\n|$/));
  const counts = [',', ';', '\t', '|'].map((d) => [d, firstLine.split(d).length - 1] as const);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0]![1] > 0 ? counts[0]![0] : ',';
}

/** Validates data files; returns one message per problem. */
export function dataFileErrors(files: DataFile[]): string[] {
  const errors: string[] = [];
  const names = new Set<string>();
  for (const f of files) {
    if (!f.name.trim()) errors.push('A data file needs a name');
    if (names.has(f.name)) errors.push(`Data file "${f.name}" appears twice`);
    names.add(f.name);
    if (f.content.length > MAX_DATA_BYTES) errors.push(`Data file "${f.name}" is larger than 1 MB`);
    try {
      const { rows } = parseCsv(f.content);
      if (!rows.length) errors.push(`Data file "${f.name}" has no rows below its header`);
    } catch (err) {
      errors.push(`Data file "${f.name}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return errors;
}

/**
 * Hands rows to a scenario's iterations. With several locations, `segment` keeps every location to
 * its own slice of the rows (row i goes to location i mod count) so "unique" stays unique.
 */
export class DataCursor {
  private next = 0;
  private readonly perVu = new Map<number, number>();
  readonly rows: Array<Record<string, string>>;
  exhausted = false;

  constructor(
    allRows: Array<Record<string, string>>,
    readonly binding: DataBinding,
    segment: { index: number; count: number } = { index: 0, count: 1 },
  ) {
    const partition = binding.order === 'unique' && segment.count > 1;
    this.rows = partition ? allRows.filter((_, i) => i % segment.count === segment.index) : allRows;
  }

  /** The row for a VU's iteration, or null once a unique shared file runs out. */
  row(vu: number, iter: number): Record<string, string> | null {
    const n = this.rows.length;
    if (!n) return null;
    const { mode, order } = this.binding;
    if (order === 'random') return this.rows[Math.floor(Math.random() * n)]!;
    if (mode === 'shared') {
      if (order === 'unique') {
        if (this.next >= n) {
          this.exhausted = true;
          return null;
        }
        return this.rows[this.next++]!;
      }
      return this.rows[this.next++ % n]!;
    }
    if (order === 'unique') {
      // Each VU keeps one row of its own for the whole test (one user account per VU).
      let idx = this.perVu.get(vu);
      if (idx === undefined) {
        idx = this.perVu.size % n;
        this.perVu.set(vu, idx);
      }
      return this.rows[idx]!;
    }
    return this.rows[iter % n]!;
  }
}
