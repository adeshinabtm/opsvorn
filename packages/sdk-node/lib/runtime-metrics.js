// @ts-check
'use strict';

// Node.js runtime metrics, named after Datadog's runtime.node.* metrics where they exist so
// dashboards and monitors carry over. Units: CPU in percent of one core, memory in bytes, times in
// nanoseconds (as Datadog), utilization as a fraction.

const os = require('os');
const v8 = require('v8');
const { performance, monitorEventLoopDelay, PerformanceObserver } = require('perf_hooks');
const { ExpHistogram } = require('./metrics');
const { nanos, keyValues } = require('./otlp');
const { debug } = require('./log');

const ELD_RESOLUTION_MS = 10;
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const GC_TYPES = /** @type {Record<number, string>} */ ({
  1: 'scavenge',
  2: NODE_MAJOR >= 22 ? 'minor_mark_sweep' : 'minor_mark_compact',
  4: 'mark_sweep_compact',
  8: 'incremental_marking',
  16: 'process_weak_callbacks',
});
const REQUEST_RESOURCE = /Req(Wrap|Callback|Promise)?$|^(Write|Shutdown|Connect|Send)Wrap$|^Query\w*Wrap$/;

/** @param {string} name @param {string} unit @param {number} value @param {number} t @param {Record<string, string>} [attrs] */
function gauge(name, unit, value, t, attrs) {
  return { name, unit, gauge: { dataPoints: [{ attributes: attrs ? keyValues(attrs) : [], timeUnixNano: nanos(t), asDouble: value }] } };
}

/**
 * @param {string} name
 * @param {string} unit
 * @param {Array<{ value: number, attrs?: Record<string, string> }>} points
 * @param {number} t
 */
function gauges(name, unit, points, t) {
  return { name, unit, gauge: { dataPoints: points.map((p) => ({ attributes: p.attrs ? keyValues(p.attrs) : [], timeUnixNano: nanos(t), asDouble: p.value })) } };
}

/**
 * @param {string} name
 * @param {string} unit
 * @param {Array<{ hist: ExpHistogram, attrs?: Record<string, string> }>} hists
 * @param {number} start
 * @param {number} t
 */
function histograms(name, unit, hists, start, t) {
  return { name, unit, exponentialHistogram: { aggregationTemporality: 1, dataPoints: hists.map((h) => h.hist.point(h.attrs ?? {}, start, t)) } };
}

class RuntimeMetrics {
  constructor() {
    this.lastMs = Date.now();
    this.lastCpu = process.cpuUsage();
    this.lastElu = performance.eventLoopUtilization();
    /** @type {import('perf_hooks').IntervalHistogram | undefined} */
    this.eld = undefined;
    try {
      this.eld = monitorEventLoopDelay({ resolution: ELD_RESOLUTION_MS });
      this.eld.enable();
    } catch (err) {
      debug('event loop delay monitoring unavailable', err);
    }
    this.gcTotal = new ExpHistogram();
    /** @type {Map<string, ExpHistogram>} */
    this.gcByType = new Map();
    /** @type {PerformanceObserver | undefined} */
    this.gcObserver = undefined;
    try {
      this.gcObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) this.onGc(entry);
      });
      this.gcObserver.observe({ entryTypes: ['gc'] });
    } catch (err) {
      debug('GC observation unavailable', err);
    }
  }

  /** @param {import('perf_hooks').PerformanceEntry} entry */
  onGc(entry) {
    const ns = entry.duration * 1e6;
    const detail = /** @type {any} */ (entry).detail;
    const kind = detail && typeof detail.kind === 'number' ? detail.kind : /** @type {any} */ (entry).kind;
    const type = GC_TYPES[kind] ?? 'unknown';
    this.gcTotal.record(ns);
    let h = this.gcByType.get(type);
    if (!h) {
      h = new ExpHistogram();
      this.gcByType.set(type, h);
    }
    h.record(ns);
  }

  /**
   * Event loop delay for the interval as an exponential histogram (ns), rebuilt from the
   * monitor's percentiles with the timer resolution subtracted as in dd-trace.
   */
  eventLoopDelay() {
    const eld = this.eld;
    if (!eld) return undefined;
    const count = Number(/** @type {any} */ (eld).count ?? 0);
    const hist = new ExpHistogram();
    if (count > 0) {
      const base = ELD_RESOLUTION_MS * 1e6;
      const pts = [...eld.percentiles.entries()].sort((a, b) => a[0] - b[0]);
      let prevCum = 0;
      for (const [p, v] of pts) {
        const cum = Math.round((count * p) / 100);
        const n = cum - prevCum;
        if (n > 0) hist.record(Math.max(v - base, 0), n);
        prevCum = Math.max(prevCum, cum);
      }
      if (prevCum < count) hist.record(Math.max(eld.max - base, 0), count - prevCum);
      hist.min = Math.max(eld.min - base, 0);
      hist.max = Math.max(eld.max - base, 0);
      hist.sum = Math.max(eld.mean - base, 0) * count;
    }
    eld.reset();
    return hist.count ? hist : undefined;
  }

  /** @returns {any[]} OTLP metrics for the interval since the previous call */
  collect() {
    const now = Date.now();
    const start = this.lastMs;
    const elapsedMs = Math.max(now - start, 1);
    this.lastMs = now;
    /** @type {any[]} */
    const out = [];

    const cpu = process.cpuUsage(this.lastCpu);
    this.lastCpu = process.cpuUsage();
    const user = (cpu.user / 1000 / elapsedMs) * 100;
    const system = (cpu.system / 1000 / elapsedMs) * 100;
    out.push(gauge('runtime.node.cpu.user', '%', user, now), gauge('runtime.node.cpu.system', '%', system, now), gauge('runtime.node.cpu.total', '%', user + system, now));

    const mem = process.memoryUsage();
    out.push(
      gauge('runtime.node.mem.rss', 'By', mem.rss, now),
      gauge('runtime.node.mem.heap_total', 'By', mem.heapTotal, now),
      gauge('runtime.node.mem.heap_used', 'By', mem.heapUsed, now),
      gauge('runtime.node.mem.external', 'By', mem.external, now),
      gauge('runtime.node.mem.array_buffers', 'By', mem.arrayBuffers ?? 0, now),
      gauge('runtime.node.mem.total', 'By', os.totalmem(), now),
      gauge('runtime.node.mem.free', 'By', os.freemem(), now),
    );

    const heap = v8.getHeapStatistics();
    for (const key of /** @type {Array<keyof import('v8').HeapInfo>} */ ([
      'total_heap_size',
      'total_heap_size_executable',
      'total_physical_size',
      'total_available_size',
      'used_heap_size',
      'heap_size_limit',
      'malloced_memory',
      'peak_malloced_memory',
    ])) {
      out.push(gauge(`runtime.node.heap.${key}`, 'By', Number(heap[key]) || 0, now));
    }
    out.push(
      gauge('runtime.node.heap.number_of_native_contexts', '{context}', Number(heap.number_of_native_contexts) || 0, now),
      gauge('runtime.node.heap.number_of_detached_contexts', '{context}', Number(heap.number_of_detached_contexts) || 0, now),
    );
    const spaces = v8.getHeapSpaceStatistics();
    /** @param {(s: import('v8').HeapSpaceInfo) => number} pick */
    const bySpace = (pick) => spaces.map((s) => ({ value: pick(s), attrs: { heap_space: s.space_name } }));
    out.push(
      gauges('runtime.node.heap.size.by.space', 'By', bySpace((s) => s.space_size), now),
      gauges('runtime.node.heap.used_size.by.space', 'By', bySpace((s) => s.space_used_size), now),
      gauges('runtime.node.heap.available_size.by.space', 'By', bySpace((s) => s.space_available_size), now),
      gauges('runtime.node.heap.physical_size.by.space', 'By', bySpace((s) => s.physical_space_size), now),
    );

    out.push(gauge('runtime.node.process.uptime', 's', process.uptime(), now));

    const delay = this.eventLoopDelay();
    if (delay) out.push(histograms('runtime.node.event_loop.delay', 'ns', [{ hist: delay }], start, now));
    const elu = performance.eventLoopUtilization(this.lastElu);
    this.lastElu = performance.eventLoopUtilization();
    if (Number.isFinite(elu.utilization)) out.push(gauge('runtime.node.event_loop.utilization', 'fraction', elu.utilization, now));

    if (this.gcTotal.count) {
      out.push(histograms('runtime.node.gc.pause', 'ns', [{ hist: this.gcTotal }], start, now));
      out.push(histograms('runtime.node.gc.pause.by.type', 'ns', [...this.gcByType].map(([type, hist]) => ({ hist, attrs: { gc_type: type } })), start, now));
      this.gcTotal = new ExpHistogram();
      this.gcByType = new Map();
    }

    const getInfo = /** @type {any} */ (process).getActiveResourcesInfo;
    if (typeof getInfo === 'function') {
      /** @type {Map<string, number>} */
      const byType = new Map();
      let handles = 0;
      let requests = 0;
      for (const name of /** @type {string[]} */ (getInfo.call(process))) {
        byType.set(name, (byType.get(name) ?? 0) + 1);
        if (REQUEST_RESOURCE.test(name)) requests++;
        else handles++;
      }
      out.push(
        gauge('runtime.node.process.active_handles', '{handle}', handles, now),
        gauge('runtime.node.process.active_requests', '{request}', requests, now),
        gauges('runtime.node.process.active_resources', '{resource}', [...byType].map(([type, n]) => ({ value: n, attrs: { resource_type: type } })), now),
      );
    }
    return out;
  }

  stop() {
    try {
      this.eld?.disable();
      this.gcObserver?.disconnect();
    } catch {
      // ignore
    }
  }
}

module.exports = { RuntimeMetrics, GC_TYPES };
