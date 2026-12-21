// Splits Azure push bodies into records: a diagnostic-settings envelope `{"records": […]}`, a
// plain array of records or envelopes, NDJSON, or several JSON values concatenated (the forwarder
// joins the envelopes of an Event Hub batch, and storage exports are JSON lines).
import { isObject } from '../intake/common';
import { noteError } from './util';

export interface JsonValues {
  values: unknown[];
  /** Values that are not valid JSON. */
  invalid: number;
  errors: string[];
}

const WS = new Set([0x20, 0x09, 0x0a, 0x0d, 0x2c, 0xfeff]);

/** Parses one JSON document, or a sequence of them separated by whitespace, newlines or commas. */
export function splitJsonValues(text: string): JsonValues {
  const out: JsonValues = { values: [], invalid: 0, errors: [] };
  const trimmed = text.trim();
  if (!trimmed) return out;
  try {
    out.values.push(JSON.parse(trimmed));
    return out;
  } catch {
    // several values, or broken JSON: scan value by value below
  }
  const n = text.length;
  let i = 0;
  while (i < n) {
    if (WS.has(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    const c = text.charCodeAt(i);
    if (c === 0x7b || c === 0x5b) {
      let depth = 0;
      let inString = false;
      let closed = false;
      for (; i < n; i++) {
        const ch = text.charCodeAt(i);
        if (inString) {
          if (ch === 0x5c) i++;
          else if (ch === 0x22) inString = false;
          else if (ch === 0x0a) break; // JSON strings can't span lines
        } else if (ch === 0x22) inString = true;
        else if (ch === 0x7b || ch === 0x5b) depth++;
        else if (ch === 0x7d || ch === 0x5d) {
          depth--;
          if (depth === 0) {
            i++;
            closed = true;
            break;
          }
        }
      }
      if (closed) {
        parseChunk(out, text.slice(start, i), start);
      } else {
        // An unterminated value loses its first line only, so one truncated or corrupt line
        // doesn't take the rest of an NDJSON body with it.
        let end = text.indexOf('\n', start);
        if (end < 0) end = n;
        parseChunk(out, text.slice(start, end).trim(), start);
        i = end + 1;
      }
    } else {
      // A scalar or a stray line: up to the end of the line.
      let end = text.indexOf('\n', i);
      if (end < 0) end = n;
      parseChunk(out, text.slice(start, end).trim(), start);
      i = end + 1;
    }
  }
  return out;
}

function parseChunk(out: JsonValues, chunk: string, offset: number): void {
  if (!chunk) return;
  try {
    out.values.push(JSON.parse(chunk));
  } catch {
    out.invalid++;
    noteError(out.errors, `invalid JSON at byte ${offset}`);
  }
}

/** All records of a body, envelopes unwrapped. */
export function splitAzureBody(text: string): JsonValues {
  const parsed = splitJsonValues(text);
  const records: unknown[] = [];
  const add = (v: unknown, depth: number): void => {
    if (Array.isArray(v) && depth < 2) {
      for (const x of v) add(x, depth + 1);
    } else if (isObject(v) && Array.isArray(v.records)) {
      for (const x of v.records) records.push(x);
    } else {
      records.push(v);
    }
  };
  for (const v of parsed.values) add(v, 0);
  return { values: records, invalid: parsed.invalid, errors: parsed.errors };
}
