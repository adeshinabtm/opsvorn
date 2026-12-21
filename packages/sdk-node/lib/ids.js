// @ts-check
'use strict';

// Trace (128-bit) and span (64-bit) ids as lowercase hex, from a pooled random buffer.

const crypto = require('crypto');

const POOL_SIZE = 8192;
const pool = Buffer.allocUnsafe(POOL_SIZE);
let offset = POOL_SIZE;

/** @param {number} n */
function randomHex(n) {
  if (offset + n > POOL_SIZE) {
    crypto.randomFillSync(pool);
    offset = 0;
  }
  const start = offset;
  offset += n;
  return pool.toString('hex', start, start + n);
}

const ZERO_TRACE = '0'.repeat(32);
const ZERO_SPAN = '0'.repeat(16);

function traceId() {
  let id = randomHex(16);
  while (id === ZERO_TRACE) id = randomHex(16);
  return id;
}

function spanId() {
  let id = randomHex(8);
  while (id === ZERO_SPAN) id = randomHex(8);
  return id;
}

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;

/** @param {unknown} id */
function isValidTraceId(id) {
  return typeof id === 'string' && HEX32.test(id) && id !== ZERO_TRACE;
}

/** @param {unknown} id */
function isValidSpanId(id) {
  return typeof id === 'string' && HEX16.test(id) && id !== ZERO_SPAN;
}

const MAX_U64 = (1n << 64n) - 1n;

/**
 * Unsigned decimal (Datadog) → zero-padded hex of `chars` characters, or undefined.
 * @param {string} dec
 * @param {16 | 32} chars
 */
function decimalToHex(dec, chars) {
  if (!/^\d{1,20}$/.test(dec)) return undefined;
  const n = BigInt(dec);
  if (n === 0n || n > MAX_U64) return undefined;
  return n.toString(16).padStart(chars, '0');
}

/** Hex id → unsigned decimal of its low 64 bits (Datadog headers). @param {string} hex */
function hexToDecimal(hex) {
  return BigInt(`0x${hex.slice(-16)}`).toString(10);
}

module.exports = { traceId, spanId, isValidTraceId, isValidSpanId, decimalToHex, hexToDecimal, randomHex };
