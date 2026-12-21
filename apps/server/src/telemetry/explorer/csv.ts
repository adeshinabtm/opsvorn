// CSV for the Data explorer: parsing uploads into typed reference tables, and writing results.
import { RESERVED } from './parser';
import { parseTimestamp } from './timeparse';
import type { UserTableColumn } from './catalog';

export const MAX_CSV_ROWS = 50_000;
export const MAX_CSV_COLUMNS = 100;
export const MAX_CSV_BYTES = 16 * 1024 * 1024;
const MAX_CELL = 10_000;

export class CsvError extends Error {}

export interface ParsedCsv {
  header: string[];
  rows: string[][];
}

function detectDelimiter(text: string): string {
  const firstLine = text.slice(0, Math.max(0, text.search(/\r?\n/)) || text.length);
  let best = ',';
  let bestCount = 0;
  for (const d of [',', ';', '\t', '|']) {
    let n = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (ch === d && !quoted) n++;
    }
    if (n > bestCount) {
      best = d;
      bestCount = n;
    }
  }
  return best;
}

/** RFC 4180 CSV (quoted fields, doubled quotes, CRLF or LF); the delimiter is detected from the header. */
export function parseCsv(input: string): ParsedCsv {
  if (input.length > MAX_CSV_BYTES) throw new CsvError(`The file is larger than ${MAX_CSV_BYTES / 1024 / 1024} MB`);
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const d = detectDelimiter(text);
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  let line = 1;
  const endField = () => {
    if (field.length > MAX_CELL) throw new CsvError(`Line ${line}: a value is longer than ${MAX_CELL.toLocaleString('en-US')} characters`);
    row.push(wasQuoted ? field : field.trim());
    field = '';
    wasQuoted = false;
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0] === '')) {
      if (records.length > MAX_CSV_ROWS) throw new CsvError(`The file has more than ${MAX_CSV_ROWS.toLocaleString('en-US')} rows`);
      records.push(row);
    }
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else {
        if (ch === '\n') line++;
        field += ch;
      }
    } else if (ch === '"' && field.trim() === '') {
      quoted = true;
      wasQuoted = true;
      field = '';
    } else if (ch === d) endField();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
      line++;
    } else field += ch;
  }
  if (quoted) throw new CsvError('The file ends inside a quoted value');
  if (field !== '' || row.length) endRow();
  const header = records.shift();
  if (!header || !header.some((h) => h !== '')) throw new CsvError('The file has no header row');
  if (header.length > MAX_CSV_COLUMNS) throw new CsvError(`The file has more than ${MAX_CSV_COLUMNS} columns`);
  records.forEach((r, i) => {
    if (r.length > header.length) throw new CsvError(`Row ${i + 2} has ${r.length} values but the header has ${header.length} columns`);
  });
  return { header, rows: records };
}

/** A column name usable in queries without quotes: lower-case letters, digits and underscores. */
export function columnName(raw: string, i: number): string {
  let n = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  if (!n) n = `column_${i + 1}`;
  if (/^[0-9]/.test(n)) n = `c_${n}`;
  if (RESERVED.has(n.toUpperCase())) n = `${n}_`;
  return n;
}

export function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    let out = n;
    for (let k = 2; seen.has(out); k++) out = `${n.slice(0, 56)}_${k}`;
    seen.add(out);
    return out;
  });
}

const NUM = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOL: Record<string, boolean> = { true: true, false: false, t: true, f: false, yes: true, no: false, y: true, n: false };

type CellType = UserTableColumn['type'];

function isNumber(v: string): boolean {
  // identifiers with leading zeros (zip codes, account numbers) and long digit strings stay text
  if (!NUM.test(v) || /^[+-]?0\d/.test(v) || v.replace(/[^0-9]/g, '').length > 15) return false;
  return Number.isFinite(Number(v));
}

function isJson(v: string): boolean {
  if (!/^[[{]/.test(v)) return false;
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
}

/** The narrowest type that fits every non-empty value: bool, number, timestamp, json, else text. */
export function inferType(values: string[], now = Date.now()): CellType {
  const present = values.filter((v) => v !== '');
  if (!present.length) return 'text';
  if (present.every((v) => BOOL[v.toLowerCase()] !== undefined)) return 'bool';
  if (present.every(isNumber)) return 'number';
  if (present.every((v) => /^\d{4}-\d{2}-\d{2}/.test(v) && parseTimestamp(v, now) !== null)) return 'timestamp';
  if (present.every(isJson)) return 'json';
  return 'text';
}

/** A cell converted to its column type (null when empty or not convertible). */
export function convertCell(v: string | undefined, type: CellType, now = Date.now()): unknown {
  if (v === undefined || v === '') return null;
  switch (type) {
    case 'bool':
      return BOOL[v.toLowerCase()] ?? null;
    case 'number': {
      const n = Number(v);
      return NUM.test(v) && Number.isFinite(n) ? n : null;
    }
    case 'timestamp':
      return parseTimestamp(v, now)?.iso ?? null;
    case 'json':
      try {
        return JSON.parse(v);
      } catch {
        return null;
      }
    default:
      return v;
  }
}

export interface TypedTable {
  columns: UserTableColumn[];
  rows: unknown[][];
}

/** Parses a CSV upload into typed columns (inferred unless given) and normalized rows. */
export function typedCsv(text: string, types: Record<string, CellType> = {}, now = Date.now()): TypedTable {
  const { header, rows } = parseCsv(text);
  const names = uniqueNames(header.map(columnName));
  const columns = names.map((name, i) => ({ name, type: types[name] ?? types[header[i] ?? ''] ?? inferType(rows.map((r) => r[i] ?? ''), now) }));
  return { columns, rows: rows.map((r) => columns.map((col, i) => convertCell(r[i], col.type, now))) };
}

function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) || /^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A result as CSV text (header row first). */
export function toCsv(columns: Array<{ name: string }>, rows: unknown[][]): string {
  return [columns.map((c) => csvCell(c.name)).join(','), ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';
}
