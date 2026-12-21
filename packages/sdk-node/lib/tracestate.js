// @ts-check
'use strict';

// W3C tracestate list, compatible with the OpenTelemetry API's TraceState interface.

const MAX_MEMBERS = 32;
const KEY = /^(?:[a-z][_0-9a-z\-*/]{0,255}|[a-z0-9][_0-9a-z\-*/]{0,240}@[a-z][_0-9a-z\-*/]{0,13})$/;
const VALUE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;

class TraceState {
  /** @param {Array<[string, string]>} [entries] */
  constructor(entries) {
    /** @type {Array<[string, string]>} */
    this._entries = entries ?? [];
  }

  /** @param {string | string[] | undefined} header */
  static parse(header) {
    const raw = Array.isArray(header) ? header.join(',') : header;
    /** @type {Array<[string, string]>} */
    const entries = [];
    if (raw) {
      const seen = new Set();
      for (const part of raw.split(',')) {
        const item = part.trim();
        if (!item) continue;
        const i = item.indexOf('=');
        if (i <= 0) continue;
        const key = item.slice(0, i).trim();
        const value = item.slice(i + 1).trim();
        if (!KEY.test(key) || !VALUE.test(value) || seen.has(key)) continue;
        seen.add(key);
        entries.push([key, value]);
        if (entries.length >= MAX_MEMBERS) break;
      }
    }
    return new TraceState(entries);
  }

  /** @param {string} key */
  get(key) {
    for (const [k, v] of this._entries) if (k === key) return v;
    return undefined;
  }

  /** Returns a copy with key set and moved to the front (W3C mutation rule). @param {string} key @param {string} value */
  set(key, value) {
    if (!KEY.test(key) || !VALUE.test(value)) return this;
    /** @type {Array<[string, string]>} */
    const next = [[key, value]];
    for (const e of this._entries) if (e[0] !== key && next.length < MAX_MEMBERS) next.push(e);
    return new TraceState(next);
  }

  /** @param {string} key */
  unset(key) {
    return new TraceState(this._entries.filter(([k]) => k !== key));
  }

  serialize() {
    return this._entries.map(([k, v]) => `${k}=${v}`).join(',');
  }
}

/**
 * Parses the OpenTelemetry `ot` member value ("th:8;rv:0123...").
 * @param {string | undefined} value
 */
function parseOt(value) {
  /** @type {{ th?: string, rv?: string, rest: string[] }} */
  const out = { rest: [] };
  if (!value) return out;
  for (const part of value.split(';')) {
    const i = part.indexOf(':');
    if (i <= 0) continue;
    const k = part.slice(0, i);
    const v = part.slice(i + 1);
    if (k === 'th' && /^[0-9a-f]{1,14}$/.test(v)) out.th = v;
    else if (k === 'rv' && /^[0-9a-f]{14}$/.test(v)) out.rv = v;
    else out.rest.push(part);
  }
  return out;
}

/** @param {{ th?: string, rv?: string, rest: string[] }} ot */
function serializeOt(ot) {
  const parts = [];
  if (ot.th !== undefined) parts.push(`th:${ot.th}`);
  if (ot.rv !== undefined) parts.push(`rv:${ot.rv}`);
  parts.push(...ot.rest);
  return parts.join(';');
}

module.exports = { TraceState, parseOt, serializeOt };
