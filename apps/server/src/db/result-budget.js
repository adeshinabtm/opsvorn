import { getHeapStatistics } from 'node:v8';
import { totalmem } from 'node:os';

const MB = 1024 * 1024;
export const DB_RESULT_LIMIT = 'OPSVORN_DB_RESULT_LIMIT';

export function databaseMemory() {
  const heap = getHeapStatistics().heap_size_limit;
  const constrained = process.constrainedMemory?.();
  return Math.max(32 * MB, Math.min(heap, totalmem(), constrained > 0 ? constrained : heap));
}

export function databaseResultBudget() { return Math.max(8 * MB, Math.floor(databaseMemory() * 0.18)); }

/** An upper bound for in-process rows; stops visiting a large object once the budget is exhausted. */
export function rowBytes(value, remaining = Infinity, depth = 0) {
  if (remaining <= 0) return 0;
  if (value === null || value === undefined) return 0;
  if (typeof value === 'string') return Math.min(remaining, Buffer.byteLength(value));
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return Math.min(remaining, 8);
  if (value instanceof Uint8Array) return Math.min(remaining, value.byteLength);
  if (value instanceof Date) return Math.min(remaining, 32);
  if (typeof value !== 'object') return 0;
  if (depth >= 16) return Math.min(remaining, 64);
  let size = 24;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (size >= remaining) break;
      size += 8 + rowBytes(entry, remaining - size, depth + 1);
    }
  } else {
    for (const [key, entry] of Object.entries(value)) {
      if (size >= remaining) break;
      size += 24 + Buffer.byteLength(key);
      if (size < remaining) size += rowBytes(entry, remaining - size, depth + 1);
    }
  }
  return Math.min(remaining, size);
}

/** No SQL parameters or values in logs: only the driver name or the operation and first table. */
export function queryName(sql, name) {
  if (name && /^[\w.-]{1,80}$/.test(name)) return name;
  const operation = /^\s*(select|insert|update|delete|with|fetch|declare|call)\b/i.exec(sql)?.[1]?.toLowerCase() ?? 'query';
  const table = /\b(?:from|into|update|table)\s+["`]?([\w.]+)/i.exec(sql)?.[1];
  return table ? `${operation}:${table}` : operation;
}

export function resultLimitError() {
  return Object.assign(new Error('This query returned too much data for the server memory. Narrow the request or retry with fewer rows.'), { code: DB_RESULT_LIMIT, statusCode: 413 });
}

export function checkResult(rows, sql, limit = databaseResultBudget(), report) {
  let bytes = 0;
  for (let i = 0; i < rows.length; i++) {
    bytes += rowBytes(rows[i], limit - bytes + 1);
    if (bytes > limit) {
      rows.length = 0;
      report?.(queryName(sql), i + 1, bytes, limit);
      throw resultLimitError();
    }
  }
}
