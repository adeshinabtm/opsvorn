// CSV preview for the upload form: the same parsing, column naming and type inference as the
// server (apps/server/src/telemetry/explorer/csv.ts), which stays the authority on the upload.
import type { UserColType } from './api';

export const MAX_CSV_BYTES = 16 * 1024 * 1024;
const MAX_CSV_ROWS = 50_000;
const MAX_CSV_COLUMNS = 100;
const SAMPLE_ROWS = 1000;

const RESERVED = new Set(
  (
    'ALL AND AS ASC BETWEEN BY CASE CAST CROSS DESC DISTINCT ELSE END EXCEPT EXISTS FALSE FETCH FILTER FOR FROM FULL GROUP HAVING ILIKE IN ' +
    'INNER INTERSECT INTO IS JOIN LATERAL LEFT LIKE LIMIT NATURAL NOT NULL OFFSET ON OR ORDER OUTER OVER RETURNING RIGHT SELECT SIMILAR ' +
    'THEN TRUE UNION USING WHEN WHERE WINDOW WITH WITHIN'
  ).split(' '),
);

export interface CsvPreview {
  header: string[];
  /** Column names as queries will see them. */
  names: string[];
  inferred: UserColType[];
  rows: string[][];
  rowCount: number;
  delimiter: string;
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

/** Parses the whole file (RFC 4180, delimiter from the header line); throws a readable error. */
export function previewCsv(input: string, keep = 8): CsvPreview {
  if (input.length > MAX_CSV_BYTES) throw new Error(`The file is larger than ${MAX_CSV_BYTES / 1024 / 1024} MB`);
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const d = detectDelimiter(text);
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let wasQuoted = false;
  const endField = () => {
    row.push(wasQuoted ? field : field.trim());
    field = '';
    wasQuoted = false;
  };
  const endRow = () => {
    endField();
    if (!(row.length === 1 && row[0] === '')) {
      if (records.length > MAX_CSV_ROWS) throw new Error(`The file has more than ${MAX_CSV_ROWS.toLocaleString()} rows`);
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
      } else field += ch;
    } else if (ch === '"' && field.trim() === '') {
      quoted = true;
      wasQuoted = true;
      field = '';
    } else if (ch === d) endField();
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      endRow();
    } else field += ch;
  }
  if (quoted) throw new Error('The file ends inside a quoted value');
  if (field !== '' || row.length) endRow();
  const header = records.shift();
  if (!header || !header.some((h) => h !== '')) throw new Error('The file has no header row');
  if (header.length > MAX_CSV_COLUMNS) throw new Error(`The file has more than ${MAX_CSV_COLUMNS} columns`);
  const bad = records.findIndex((r) => r.length > header.length);
  if (bad >= 0) throw new Error(`Row ${bad + 2} has ${records[bad]!.length} values but the header has ${header.length} columns`);
  const sample = records.slice(0, SAMPLE_ROWS);
  return {
    header,
    names: uniqueNames(header.map(columnName)),
    inferred: header.map((_, i) => inferType(sample.map((r) => r[i] ?? ''))),
    rows: records.slice(0, keep),
    rowCount: records.length,
    delimiter: d,
  };
}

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

function uniqueNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names.map((n) => {
    let out = n;
    for (let k = 2; seen.has(out); k++) out = `${n.slice(0, 56)}_${k}`;
    seen.add(out);
    return out;
  });
}

/** A table name from a file name: "Customer tiers (2024).csv" → customer_tiers_2024. */
export function tableNameFromFile(file: string): string {
  const base = file.replace(/\.[a-z0-9]+$/i, '');
  const n = columnName(base, 0).replace(/_+$/, '').slice(0, 63);
  return /^[a-z]/.test(n) ? n : `t_${n}`.slice(0, 63);
}

const NUM = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const BOOL = new Set(['true', 'false', 't', 'f', 'yes', 'no', 'y', 'n']);

const isNumber = (v: string) => NUM.test(v) && !/^[+-]?0\d/.test(v) && v.replace(/[^0-9]/g, '').length <= 15 && Number.isFinite(Number(v));
const isTimestamp = (v: string) => /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v.length === 10 ? `${v}T00:00:00Z` : v.replace(' ', 'T')));
function isJson(v: string): boolean {
  if (!/^[[{]/.test(v)) return false;
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
}

function inferType(values: string[]): UserColType {
  const present = values.filter((v) => v !== '');
  if (!present.length) return 'text';
  if (present.every((v) => BOOL.has(v.toLowerCase()))) return 'bool';
  if (present.every(isNumber)) return 'number';
  if (present.every(isTimestamp)) return 'timestamp';
  if (present.every(isJson)) return 'json';
  return 'text';
}
