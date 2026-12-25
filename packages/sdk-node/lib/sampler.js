// @ts-check
'use strict';

// Head sampling math (OpenTelemetry consistent probability sampling: the low 56 bits of the trace
// id are the randomness R, a trace is kept when R >= T with threshold T = (1 - p) * 2^56, and the
// threshold travels downstream as `ot=th:<hex>` in tracestate) plus the remote sampling strategy.

const { debug } = require('./log');

const TWO56 = 2n ** 56n;
const MAX_RATE = 1;

/** @param {number} p @returns {bigint} */
function thresholdFor(p) {
  if (!(p > 0)) return TWO56;
  if (p >= MAX_RATE) return 0n;
  // 2^56 does not fit a double exactly at 56 bits of precision; 2^53 steps are plenty.
  const t = BigInt(Math.round((1 - p) * 2 ** 53)) << 3n;
  return t >= TWO56 ? TWO56 - 1n : t;
}

/** Threshold as the tracestate `th` value (14 hex digits, trailing zeros removed, "0" for 100%). @param {bigint} t */
function thHex(t) {
  if (t <= 0n) return '0';
  const s = t.toString(16).padStart(14, '0').replace(/0+$/, '');
  return s || '0';
}

/** Probability encoded by a `th` value, or undefined when invalid. @param {string | undefined} th */
function rateFromTh(th) {
  if (!th || !/^[0-9a-f]{1,14}$/.test(th)) return undefined;
  const t = BigInt(`0x${th.padEnd(14, '0')}`);
  return Number(TWO56 - t) / Number(TWO56);
}

/** Effective probability of a threshold (what the kept spans' `opsvorn.sample_rate` reports). @param {bigint} t */
function rateOfThreshold(t) {
  return Number(TWO56 - t) / Number(TWO56);
}

/** @param {string} traceId @param {bigint} t */
function keepTrace(traceId, t) {
  if (t <= 0n) return true;
  if (t >= TWO56) return false;
  const r = BigInt(`0x${traceId.slice(18)}`);
  return r >= t;
}

/**
 * @typedef {object} RemoteStrategy
 * @property {number | undefined} probability strategy-wide probability
 * @property {number | undefined} defaultProbability operationSampling default
 * @property {Map<string, number>} operations per operation (root span name)
 */

/** @param {unknown} v */
function prob(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? v : undefined;
}

/**
 * Parses a Jaeger remote sampling strategy response.
 * @param {any} body
 * @returns {RemoteStrategy | undefined}
 */
function parseStrategy(body) {
  if (!body || typeof body !== 'object') return undefined;
  /** @type {RemoteStrategy} */
  const s = { probability: undefined, defaultProbability: undefined, operations: new Map() };
  const type = body.strategyType;
  if (type === 'RATE_LIMITING' || type === 1) debug('remote sampling: RATE_LIMITING strategies are not supported, using probabilities only');
  s.probability = prob(body.probabilisticSampling && body.probabilisticSampling.samplingRate);
  const ops = body.operationSampling;
  if (ops && typeof ops === 'object') {
    s.defaultProbability = prob(ops.defaultSamplingProbability);
    if (Array.isArray(ops.perOperationStrategies)) {
      for (const o of ops.perOperationStrategies) {
        const p = prob(o && o.probabilisticSampling && o.probabilisticSampling.samplingRate);
        if (o && typeof o.operation === 'string' && p !== undefined) s.operations.set(o.operation, p);
      }
    }
  }
  if (s.probability === undefined && s.defaultProbability === undefined && s.operations.size === 0) return undefined;
  return s;
}

class Sampler {
  /** @param {number} localRate */
  constructor(localRate) {
    this.localRate = localRate;
    /** @type {RemoteStrategy | undefined} */
    this.remote = undefined;
    /** @type {number | undefined} rate from the fleet remote configuration */
    this.fleetRate = undefined;
  }

  /** @param {RemoteStrategy | undefined} strategy */
  setRemote(strategy) {
    this.remote = strategy;
  }

  /** @param {number | undefined} rate */
  setFleetRate(rate) {
    this.fleetRate = rate;
  }

  /**
   * Probability for a trace whose local root is named `operation`: the server's sampling rules
   * first, then the rate of the service's fleet remote configuration, then the local
   * `OPSVORN_SAMPLE_RATE`.
   * @param {string} operation
   */
  rateFor(operation) {
    const r = this.remote;
    if (r) {
      const op = r.operations.get(operation);
      if (op !== undefined) return op;
      if (r.defaultProbability !== undefined) return r.defaultProbability;
      if (r.probability !== undefined) return r.probability;
    }
    return this.fleetRate ?? this.localRate;
  }
}

module.exports = { Sampler, thresholdFor, thHex, rateFromTh, rateOfThreshold, keepTrace, parseStrategy, TWO56 };
