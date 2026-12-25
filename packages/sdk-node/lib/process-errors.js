// @ts-check
'use strict';

// Records uncaught exceptions and unhandled promise rejections without changing what Node does
// with them:
//   - no 'unhandledRejection' listener is added (one would suppress the default crash of the
//     `throw` mode); `process.emit` is wrapped instead and the original runs first, so its return
//     value (whether the app handled the rejection) is unchanged;
//   - uncaught exceptions are observed with 'uncaughtExceptionMonitor', which runs before Node's
//     own handling and never changes it.
// When the process is about to crash, open spans of the failing request are ended, pending traces
// are resolved and everything queued is delivered synchronously before Node prints the error.
// A rejection is recorded after its 'unhandledRejection' emit, never during it: in the `throw` mode
// Node builds the crash message from the error right after the emit, and reading `error.stack`
// first would make that message point into Node's internals instead of the line that created the
// error.

const ctxm = require('./context');
const { KIND, STATUS, recordedBy } = require('./span');
const stack = require('./stack');
const { exceptionAttributes, SEVERITY } = require('./logs');
const { debug } = require('./log');

const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 100;

/**
 * @typedef {object} ProcessErrorDeps
 * @property {import('./tracer').TracerCore} core
 * @property {import('./logs').Logs | undefined} logs log records are emitted only when set
 * @property {{ flushSync(): void }} exporter
 * @property {import('./span').Scope} scope
 * @property {() => void} [beforeFatalFlush] called before the synchronous flush on a crash
 */

class ProcessErrors {
  /** @param {ProcessErrorDeps} deps */
  constructor(deps) {
    this.deps = deps;
    this.installed = false;
    /**
     * The rejection being processed (Node handles rejections synchronously: emit, then in `throw`
     * mode the uncaught exception), recorded by the monitor if it crashes the process, else on the
     * next microtask. `ctx` is the context active at the emit (the rejected promise's).
     * @type {{ reason: unknown, ctx: import('./context').Ctx, done: boolean } | undefined}
     */
    this.current = undefined;
    /** `strict` mode: the monitor saw the rejection first and recorded it; skip the emit that follows. */
    this.skipNextRejection = false;
    this.windowStart = 0;
    this.windowCount = 0;
    this.crashed = false;
    /** @type {Function | undefined} */
    this.origEmit = undefined;
    /** @type {Function | undefined} */
    this.wrappedEmit = undefined;
    this.hadOwnEmit = false;
    this.onMonitor = this.onMonitor.bind(this);
  }

  install() {
    if (this.installed) return;
    this.installed = true;
    const self = this;
    const orig = process.emit;
    this.origEmit = orig;
    this.hadOwnEmit = Object.prototype.hasOwnProperty.call(process, 'emit');
    // Recorded before the app's listeners run: one of them may call process.exit().
    /** @this {any} */
    const wrapped = function emit(/** @type {any} */ event) {
      if (event === 'unhandledRejection' && self.installed) {
        try {
          self.onRejection(arguments[1]);
        } catch (err) {
          debug('recording an unhandled rejection failed', err);
        }
      }
      return Reflect.apply(orig, this, arguments);
    };
    this.wrappedEmit = wrapped;
    process.emit = /** @type {any} */ (wrapped);
    process.on('uncaughtExceptionMonitor', this.onMonitor);
  }

  uninstall() {
    if (!this.installed) return;
    this.installed = false;
    process.removeListener('uncaughtExceptionMonitor', this.onMonitor);
    // Only undo the wrapper when nobody wrapped process.emit on top of it; otherwise it stays as a
    // pass-through (installed = false).
    if (process.emit === this.wrappedEmit) {
      if (this.hadOwnEmit) process.emit = /** @type {any} */ (this.origEmit);
      else delete (/** @type {any} */ (process).emit);
    }
  }

  allow() {
    const now = Date.now();
    if (now - this.windowStart > WINDOW_MS) {
      this.windowStart = now;
      this.windowCount = 0;
    }
    if (this.windowCount >= MAX_PER_WINDOW) return false;
    this.windowCount++;
    return true;
  }

  /** @param {unknown} reason */
  onRejection(reason) {
    if (this.skipNextRejection) {
      this.skipNextRejection = false;
      return;
    }
    /** @type {NonNullable<ProcessErrors['current']>} */
    const cur = { reason, ctx: ctxm.active(), done: false };
    this.current = cur;
    queueMicrotask(() => {
      if (this.current === cur) this.recordPending();
    });
  }

  /**
   * Records the rejection being processed, if any: on the microtask after its emit, or earlier when
   * the process exits first (an 'unhandledRejection' listener calling process.exit(), a crash).
   */
  recordPending() {
    const cur = this.current;
    this.current = undefined;
    if (!cur) return;
    try {
      this.recordRejection(cur, false);
    } catch (err) {
      debug('recording an unhandled rejection failed', err);
    }
  }

  /**
   * @param {NonNullable<ProcessErrors['current']>} cur
   * @param {boolean} fatal
   */
  recordRejection(cur, fatal) {
    if (cur.done || !this.installed) return;
    cur.done = true;
    if (fatal || this.allow()) this.record(cur.reason, 'unhandledRejection', fatal, cur.ctx);
    else debug('too many process errors, not recording this unhandled rejection');
  }

  /** @param {unknown} err @param {string} origin */
  onMonitor(err, origin) {
    try {
      const fatal = this.isFatal();
      const kind = origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException';
      let recorded = false;
      const cur = this.current && !this.current.done ? this.current : undefined;
      if (kind === 'unhandledRejection') {
        // Node wraps rejection reasons that are not errors in an ERR_UNHANDLED_REJECTION error.
        if (cur && (Object.is(cur.reason, err) || /** @type {any} */ (err)?.code === 'ERR_UNHANDLED_REJECTION')) {
          // `throw` mode: the rejection just emitted is raised as an uncaught exception.
          this.recordRejection(cur, fatal);
          recorded = true;
        } else {
          // `strict` mode raises first and emits 'unhandledRejection' afterwards if handled.
          this.skipNextRejection = true;
          queueMicrotask(() => {
            this.skipNextRejection = false;
          });
        }
      } else if (cur && Object.is(cur.reason, err)) {
        // An 'unhandledRejection' listener rethrew the reason.
        this.recordRejection(cur, fatal);
        recorded = true;
      }
      if (!recorded && (fatal || this.allow())) this.record(err, kind, fatal);
      if (fatal) this.crash();
    } catch (e) {
      debug('recording an uncaught exception failed', e);
    }
  }

  isFatal() {
    const p = /** @type {any} */ (process);
    if (typeof p.hasUncaughtExceptionCaptureCallback === 'function' && p.hasUncaughtExceptionCaptureCallback()) return false;
    return process.listenerCount('uncaughtException') === 0;
  }

  /**
   * A dedicated error span (child of the active span or of the span the error escaped from, else a
   * new trace) plus an error log.
   * @param {unknown} err
   * @param {'unhandledRejection' | 'uncaughtException'} origin
   * @param {boolean} fatal
   * @param {import('./context').Ctx} [ctx] context to record in (default: the active one)
   * @returns {{ span: import('./span').Span, log: import('./otlp').LogRecord | undefined }}
   */
  record(err, origin, fatal, ctx) {
    const { core, logs, scope } = this.deps;
    const name = origin === 'unhandledRejection' ? 'process.unhandled_rejection' : 'process.uncaught_exception';
    let parent = ctx ?? ctxm.active();
    const recorder = recordedBy(err);
    // An error thrown out of a span reaches the process handlers outside of it: attach the error to
    // the span that recorded it on its way out.
    if (recorder && recorder._record.core === core && !ctxm.getSpan(parent)) parent = ctxm.setSpan(parent, recorder);
    const span = core.startSpan(name, { kind: KIND.INTERNAL, attributes: { 'opsvorn.error.origin': origin, 'opsvorn.error.fatal': fatal } }, parent, scope);
    // A second exception event of an already recorded error would count it twice in error tracking.
    if (recorder) span.setStatus({ code: STATUS.ERROR, message: stack.errorMessage(err) });
    else span.fail(err);
    span.end();
    if (!logs) return { span, log: undefined };
    const what = origin === 'unhandledRejection' ? 'Unhandled promise rejection' : 'Uncaught exception';
    const log = logs.emit({
      severity: fatal ? SEVERITY.FATAL : SEVERITY.ERROR,
      body: `${what}: ${stack.errorType(err)}: ${stack.errorMessage(err)}`,
      attributes: { ...exceptionAttributes(err), 'opsvorn.error.origin': origin },
      logger: 'process',
      span,
      scope,
    });
    return { span, log };
  }

  /** The process is about to die: end what is open, resolve every trace, deliver synchronously. */
  crash() {
    if (this.crashed) return;
    this.crashed = true;
    this.recordPending();
    const { core, exporter } = this.deps;
    /** @type {any} */
    let s = ctxm.getSpan(ctxm.active());
    while (s && typeof s.end === 'function' && s._record && s._record.core === core) {
      if (!s.ended) {
        s.setAttribute('opsvorn.process.crashed', true);
        s.end();
      }
      s = s._parent;
    }
    for (const r of [...core.pending]) {
      if (r.root && !r.root.ended) {
        r.root.setAttribute('opsvorn.process.crashed', true);
        r.root.end();
      }
    }
    core.resolveAll();
    try {
      if (this.deps.beforeFatalFlush) this.deps.beforeFatalFlush();
    } catch (err) {
      debug('pre-crash hook failed', err);
    }
    exporter.flushSync();
  }
}

module.exports = { ProcessErrors };
