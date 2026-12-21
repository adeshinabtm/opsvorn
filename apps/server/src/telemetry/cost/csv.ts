// A streaming CSV parser (RFC 4180 plus the quirks of billing exports): quoted fields with
// embedded delimiters, quotes ("") and newlines, CRLF/LF/CR line endings, a UTF-8 byte order mark,
// and comma, semicolon, tab or pipe delimiters detected from the header line. Chunks may split
// anywhere, including inside quotes.

export class CsvError extends Error {}

export interface CsvOptions {
  /** Delimiter; detected from the first line when omitted. */
  delimiter?: string;
  /** Longest accepted field in characters (guards against an unterminated quote eating the file). */
  maxField?: number;
}

const CANDIDATES = [',', ';', '\t', '|'];

/** The candidate delimiter that occurs most often outside quotes in the first line. */
export function detectDelimiter(text: string): string {
  const counts = new Map<string, number>(CANDIDATES.map((c) => [c, 0]));
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === '\n' || c === '\r')) break;
    else if (!quoted && counts.has(c)) counts.set(c, counts.get(c)! + 1);
  }
  let best = ',';
  let max = 0;
  for (const [c, n] of counts) {
    if (n > max) {
      best = c;
      max = n;
    }
  }
  return best;
}

export class CsvParser {
  private delimiter: string | null;
  private delimiterCode = 44;
  private readonly maxField: number;
  private started = false;
  private field = '';
  private row: string[] = [];
  private inQuotes = false;
  private quotePending = false;
  private fieldStart = true;
  private skipLf = false;
  private out: string[][] = [];
  /** Rows emitted so far (excluding blank lines). */
  rows = 0;

  constructor(opts: CsvOptions = {}) {
    this.delimiter = opts.delimiter ?? null;
    this.maxField = opts.maxField ?? 1_048_576;
  }

  /** Parses a chunk and returns the rows it completed. */
  push(chunk: string): string[][] {
    if (!this.started) {
      if (!chunk) return [];
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
      this.delimiter ??= detectDelimiter(chunk);
      this.delimiterCode = this.delimiter.charCodeAt(0);
    }
    const n = chunk.length;
    let i = 0;
    while (i < n) {
      if (this.inQuotes) {
        if (this.quotePending) {
          this.quotePending = false;
          if (chunk.charCodeAt(i) === 34) {
            this.field += '"';
            i++;
            continue;
          }
          this.inQuotes = false;
          continue;
        }
        const q = chunk.indexOf('"', i);
        if (q < 0) {
          this.append(chunk.slice(i));
          break;
        }
        this.append(chunk.slice(i, q));
        i = q + 1;
        this.quotePending = true;
        continue;
      }
      const c = chunk.charCodeAt(i);
      if (this.skipLf) {
        this.skipLf = false;
        if (c === 10) {
          i++;
          continue;
        }
      }
      if (c === 34 && this.fieldStart) {
        this.inQuotes = true;
        this.fieldStart = false;
        i++;
        continue;
      }
      if (c === this.delimiterCode) {
        this.endField();
        i++;
        continue;
      }
      if (c === 10 || c === 13) {
        this.endField();
        this.endRow();
        if (c === 13) this.skipLf = true;
        i++;
        continue;
      }
      let j = i + 1;
      while (j < n) {
        const cj = chunk.charCodeAt(j);
        if (cj === this.delimiterCode || cj === 10 || cj === 13) break;
        j++;
      }
      // A quote inside an unquoted field is kept as a literal character.
      this.append(chunk.slice(i, j));
      this.fieldStart = false;
      i = j;
    }
    return this.take();
  }

  /** Flushes the last row (a file need not end with a newline). */
  end(): string[][] {
    if (this.inQuotes && !this.quotePending) throw new CsvError(`Unterminated quoted field in row ${this.rows + 1}`);
    if (this.field !== '' || this.row.length || !this.fieldStart) {
      this.endField();
      this.endRow();
    }
    return this.take();
  }

  private append(text: string) {
    this.field += text;
    if (this.field.length > this.maxField) {
      throw new CsvError(`Field longer than ${this.maxField} characters in row ${this.rows + 1} (unterminated quote?)`);
    }
  }

  private endField() {
    this.row.push(this.field);
    this.field = '';
    this.fieldStart = true;
    this.inQuotes = false;
    this.quotePending = false;
  }

  private endRow() {
    const row = this.row;
    this.row = [];
    if (row.length === 1 && row[0] === '') return;
    this.rows++;
    this.out.push(row);
  }

  private take(): string[][] {
    const rows = this.out;
    this.out = [];
    return rows;
  }
}

/** Parses a whole CSV text (tests and small files). */
export function parseCsv(text: string, opts?: CsvOptions): string[][] {
  const parser = new CsvParser(opts);
  return [...parser.push(text), ...parser.end()];
}

/** Quotes a value for CSV output when needed (and defuses spreadsheet formulas). */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let s = typeof value === 'number' ? (Number.isFinite(value) ? String(Math.round(value * 1e6) / 1e6) : '') : value;
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(s) && !/^-?\d/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
