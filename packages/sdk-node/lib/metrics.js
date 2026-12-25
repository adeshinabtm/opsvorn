// @ts-check
'use strict';

// Custom metrics aggregated in-process (delta temporality) and exported as OTLP metrics:
//   increment/decrement -> monotonic delta sum (net change per interval, like a DogStatsD count)
//   gauge               -> gauge (last value in the interval)
//   histogram/distribution/timing -> base-2 exponential histogram (percentiles in Opsvorn)
//   set                 -> gauge of distinct values seen in the interval

const { nanos, keyValues } = require('./otlp');
const { debug } = require('./log');

const MAX_SCALE = 20;
const MIN_SCALE = -10;
const MAX_BUCKETS = 160;
const MAX_SERIES = 10_000;
const MAX_SET_VALUES = 10_000;

/** Index of the bucket holding v > 0 at `scale`: bucket i covers (base^i, base^(i+1)], base = 2^(2^-scale). @param {number} v @param {number} scale */
function bucketIndex(v, scale) {
  return Math.ceil(Math.log2(v) * 2 ** scale) - 1;
}

class BucketSide {
  constructor() {
    /** @type {Map<number, number>} */
    this.counts = new Map();
    this.lo = 0;
    this.hi = -1;
  }

  /** @param {number} i @param {number} [n] */
  add(i, n = 1) {
    if (!this.counts.size) {
      this.lo = i;
      this.hi = i;
    } else {
      if (i < this.lo) this.lo = i;
      if (i > this.hi) this.hi = i;
    }
    this.counts.set(i, (this.counts.get(i) ?? 0) + n);
  }

  /** @param {number} change */
  downscale(change) {
    if (!this.counts.size) return;
    const old = this.counts;
    this.counts = new Map();
    for (const [i, c] of old) this.add(i >> change, c);
  }

  /** @param {number} i */
  widthWith(i) {
    return this.counts.size ? Math.max(this.hi, i) - Math.min(this.lo, i) + 1 : 1;
  }

  json() {
    if (!this.counts.size) return { offset: 0, bucketCounts: [] };
    const out = new Array(this.hi - this.lo + 1).fill('0');
    for (const [i, c] of this.counts) out[i - this.lo] = String(c);
    return { offset: this.lo, bucketCounts: out };
  }
}

/** Base-2 exponential histogram (OpenTelemetry's default aggregation for histograms, max 160 buckets). */
class ExpHistogram {
  constructor() {
    this.scale = MAX_SCALE;
    this.count = 0;
    this.sum = 0;
    this.min = Infinity;
    this.max = -Infinity;
    this.zero = 0;
    this.pos = new BucketSide();
    this.neg = new BucketSide();
  }

  /** @param {number} v @param {number} [n] number of observations of v */
  record(v, n = 1) {
    if (!Number.isFinite(v) || !(n > 0)) return;
    this.count += n;
    this.sum += v * n;
    if (v < this.min) this.min = v;
    if (v > this.max) this.max = v;
    if (v === 0) {
      this.zero += n;
      return;
    }
    const side = v > 0 ? this.pos : this.neg;
    const abs = Math.abs(v);
    let i = bucketIndex(abs, this.scale);
    if (side.widthWith(i) > MAX_BUCKETS) {
      const lo = Math.min(side.lo, i);
      const hi = Math.max(side.hi, i);
      let change = 0;
      while (this.scale - change > MIN_SCALE && (hi >> change) - (lo >> change) + 1 > MAX_BUCKETS) change++;
      this.scale -= change;
      this.pos.downscale(change);
      this.neg.downscale(change);
      i = bucketIndex(abs, this.scale);
    }
    side.add(i, n);
  }

  /** @param {number} p 0..1, estimated from the buckets (for tests and debugging) */
  quantile(p) {
    if (!this.count) return NaN;
    const rank = p * this.count;
    let seen = 0;
    const base = 2 ** (2 ** -this.scale);
    const negIdx = [...this.neg.counts.keys()].sort((a, b) => b - a);
    for (const i of negIdx) {
      seen += /** @type {number} */ (this.neg.counts.get(i));
      if (seen >= rank) return -(base ** i);
    }
    seen += this.zero;
    if (seen >= rank) return 0;
    const posIdx = [...this.pos.counts.keys()].sort((a, b) => a - b);
    for (const i of posIdx) {
      seen += /** @type {number} */ (this.pos.counts.get(i));
      if (seen >= rank) return Math.min(base ** (i + 1), this.max);
    }
    return this.max;
  }

  /** @param {Record<string, unknown>} attributes @param {number} startMs @param {number} endMs */
  point(attributes, startMs, endMs) {
    return {
      attributes: keyValues(attributes),
      startTimeUnixNano: nanos(startMs),
      timeUnixNano: nanos(endMs),
      count: String(this.count),
      sum: this.sum,
      scale: this.scale,
      zeroCount: String(this.zero),
      positive: this.pos.json(),
      negative: this.neg.json(),
      min: this.min,
      max: this.max,
    };
  }
}

/**
 * Tags as an object, a `k:v` array (hot-shots / DogStatsD style) or a `k:v,k2:v2` string.
 * @param {unknown} tags
 * @returns {Record<string, string>}
 */
function normalizeTags(tags) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!tags) return out;
  const list = typeof tags === 'string' ? tags.split(',') : Array.isArray(tags) ? tags : null;
  if (list) {
    for (const t of list) {
      if (typeof t !== 'string' || !t.trim()) continue;
      const s = t.trim();
      const i = s.indexOf(':');
      if (i > 0) out[s.slice(0, i)] = s.slice(i + 1);
      else if (i < 0) out[s] = 'true';
    }
    return out;
  }
  if (typeof tags === 'object') {
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (tags))) {
      if (v === undefined || v === null || typeof v === 'object' || typeof v === 'function') continue;
      out[k] = String(v);
    }
  }
  return out;
}

/** @param {Record<string, string>} tags */
function tagsKey(tags) {
  const keys = Object.keys(tags);
  if (!keys.length) return '';
  keys.sort();
  let s = '';
  for (const k of keys) s += `${k}\u0000${tags[k]}\u0001`;
  return s;
}

/**
 * @typedef {object} Series
 * @property {'count' | 'gauge' | 'hist' | 'set'} type
 * @property {string} name
 * @property {string} unit
 * @property {Record<string, string>} tags
 * @property {number} value
 * @property {ExpHistogram} [hist]
 * @property {Set<string>} [set]
 */

class Aggregator {
  constructor() {
    /** @type {Map<string, Series>} */
    this.series = new Map();
    this.startMs = Date.now();
    this.dropped = 0;
    this.warned = false;
  }

  /**
   * @param {Series['type']} type
   * @param {unknown} name
   * @param {unknown} tags
   * @param {string} unit
   * @returns {Series | undefined}
   */
  get(type, name, tags, unit) {
    if (typeof name !== 'string' || !name || name.length > 255) {
      debug('metric ignored: the name must be a non-empty string of at most 255 characters', name);
      return undefined;
    }
    const t = normalizeTags(tags);
    const key = `${type}\u0002${name}\u0002${unit}\u0002${tagsKey(t)}`;
    let s = this.series.get(key);
    if (!s) {
      if (this.series.size >= MAX_SERIES) {
        this.dropped++;
        if (!this.warned) {
          this.warned = true;
          debug(`more than ${MAX_SERIES} metric series in one interval; dropping new series until the next flush`);
        }
        return undefined;
      }
      s = { type, name, unit, tags: t, value: 0 };
      if (type === 'hist') s.hist = new ExpHistogram();
      if (type === 'set') s.set = new Set();
      this.series.set(key, s);
    }
    return s;
  }

  /** @param {unknown} name @param {number} delta @param {unknown} tags */
  count(name, delta, tags) {
    if (!Number.isFinite(delta)) return;
    const s = this.get('count', name, tags, '');
    if (s) s.value += delta;
  }

  /** @param {unknown} name @param {number} value @param {unknown} tags */
  gauge(name, value, tags) {
    if (!Number.isFinite(value)) return;
    const s = this.get('gauge', name, tags, '');
    if (s) s.value = value;
  }

  /** @param {unknown} name @param {number} value @param {unknown} tags @param {string} [unit] */
  histogram(name, value, tags, unit = '') {
    if (!Number.isFinite(value)) return;
    const s = this.get('hist', name, tags, unit);
    if (s && s.hist) s.hist.record(value);
  }

  /** @param {unknown} name @param {unknown} value @param {unknown} tags */
  set(name, value, tags) {
    if (value === undefined || value === null) return;
    const s = this.get('set', name, tags, '');
    if (s && s.set && s.set.size < MAX_SET_VALUES) s.set.add(String(value));
  }

  /**
   * OTLP metrics for the interval since the previous collect; resets the aggregator.
   * @param {number} [nowMs]
   */
  collect(nowMs = Date.now()) {
    const start = this.startMs;
    this.startMs = nowMs;
    const series = this.series;
    this.series = new Map();
    this.warned = false;
    /** @type {Map<string, any>} */
    const metrics = new Map();
    for (const s of series.values()) {
      const key = `${s.type}\u0002${s.name}\u0002${s.unit}`;
      let m = metrics.get(key);
      if (!m) {
        m = { name: s.name };
        if (s.unit) m.unit = s.unit;
        if (s.type === 'count') m.sum = { aggregationTemporality: 1, isMonotonic: true, dataPoints: [] };
        else if (s.type === 'hist') m.exponentialHistogram = { aggregationTemporality: 1, dataPoints: [] };
        else m.gauge = { dataPoints: [] };
        metrics.set(key, m);
      }
      if (s.type === 'count') m.sum.dataPoints.push({ attributes: keyValues(s.tags), startTimeUnixNano: nanos(start), timeUnixNano: nanos(nowMs), asDouble: s.value });
      else if (s.type === 'hist' && s.hist) m.exponentialHistogram.dataPoints.push(s.hist.point(s.tags, start, nowMs));
      else m.gauge.dataPoints.push({ attributes: keyValues(s.tags), timeUnixNano: nanos(nowMs), asDouble: s.type === 'set' && s.set ? s.set.size : s.value });
    }
    return [...metrics.values()];
  }
}

/**
 * Public custom metrics API. Accepts the hot-shots argument order too: a numeric third argument
 * (StatsD sample rate) is ignored because every call is aggregated in-process.
 * @param {() => Aggregator | undefined} target
 */
function createMetricsApi(target) {
  /** @param {IArguments | any[]} args @param {number} at */
  const tagsArg = (args, at) => (typeof args[at] === 'number' ? args[at + 1] : args[at]);
  /** @param {unknown} v */
  const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN);
  return {
    /** @param {string} name @param {number | Record<string, unknown> | string[]} [value] @param {Record<string, unknown> | string[] | number} [tags] */
    increment(name, value, tags) {
      const a = target();
      if (!a) return;
      if (value !== undefined && typeof value === 'object') a.count(name, 1, value);
      else a.count(name, value === undefined ? 1 : num(value), tagsArg(arguments, 2));
    },
    /** @param {string} name @param {number | Record<string, unknown> | string[]} [value] @param {Record<string, unknown> | string[] | number} [tags] */
    decrement(name, value, tags) {
      const a = target();
      if (!a) return;
      if (value !== undefined && typeof value === 'object') a.count(name, -1, value);
      else a.count(name, -(value === undefined ? 1 : num(value)), tagsArg(arguments, 2));
    },
    /** @param {string} name @param {number} value @param {Record<string, unknown> | string[] | number} [tags] */
    gauge(name, value, tags) {
      target()?.gauge(name, num(value), tagsArg(arguments, 2));
    },
    /** @param {string} name @param {number} value @param {Record<string, unknown> | string[] | number} [tags] */
    histogram(name, value, tags) {
      target()?.histogram(name, num(value), tagsArg(arguments, 2));
    },
    /** @param {string} name @param {number} value @param {Record<string, unknown> | string[] | number} [tags] */
    distribution(name, value, tags) {
      target()?.histogram(name, num(value), tagsArg(arguments, 2));
    },
    /** Durations in milliseconds; a Date is turned into the time elapsed since it. @param {string} name @param {number | Date} value @param {Record<string, unknown> | string[] | number} [tags] */
    timing(name, value, tags) {
      const ms = value instanceof Date ? Date.now() - value.getTime() : num(value);
      target()?.histogram(name, ms, tagsArg(arguments, 2), 'ms');
    },
    /** Counts distinct values per interval (DogStatsD set). @param {string} name @param {string | number} value @param {Record<string, unknown> | string[] | number} [tags] */
    set(name, value, tags) {
      target()?.set(name, value, tagsArg(arguments, 2));
    },
    /** @param {string} name @param {number} value @param {Record<string, unknown> | string[] | number} [tags] */
    unique(name, value, tags) {
      target()?.set(name, value, tagsArg(arguments, 2));
    },
  };
}

module.exports = { ExpHistogram, Aggregator, createMetricsApi, normalizeTags, bucketIndex, MAX_BUCKETS };
