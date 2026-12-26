"""Background export to Opsvorn: OTLP/HTTP JSON, gzip, one daemon thread, bounded queues.

Spans and log records are queued by the application threads (an ``append`` on a bounded deque)
and encoded, compressed and sent by a single daemon thread: in batches of 512 items or every
5 s, with metrics every 10 s. Network errors, 429 and 5xx responses are retried with jittered
exponential backoff (honouring ``Retry-After``); 413 splits the batch; other 4xx drop it. Every
drop is counted and reported through the ``opsvorn.sdk.*`` self-metrics. The SDK's own requests
run with instrumentation suppressed, so they are never traced.
"""

from __future__ import annotations

import atexit
# The first connection needs this encoding. Threads of the SDK must not import anything: a process forked
# meanwhile would wait for the lock of that import forever.
import encodings.idna  # noqa: F401
import gzip
import http.client
import json
import os
import random
import socket
import ssl
import sys
import threading
import time
from collections import deque
from email.utils import parsedate_to_datetime
from typing import Any, Callable, Deque, Dict, List, Mapping, Optional, Sequence, Tuple
from urllib.parse import urlsplit

from . import _log, context, otlp
from .version import __version__

USER_AGENT = "opsvorn-sdk-python/" + __version__
MAX_RETRY_AFTER = 30.0
MAX_BACKOFF = 5.0
SELF_SCOPE: otlp.Scope = ("opsvorn_sdk.self", __version__)

Fetch = Callable[[str, Dict[str, str]], Tuple[int, Dict[str, str], bytes]]
MetricCollector = Callable[[], Sequence[Tuple[otlp.Scope, List[Dict[str, Any]]]]]


class Transport:
    """A keep-alive HTTP(S) connection to the Opsvorn endpoint (one per exporter thread)."""

    def __init__(self, endpoint: str, headers: Mapping[str, str], timeout: float) -> None:
        u = urlsplit(endpoint)
        self.https = u.scheme == "https"
        self.host = u.hostname or "localhost"
        try:
            self.port = u.port
        except ValueError:
            self.port = None
        self.base_path = u.path.rstrip("/")
        self.headers = dict(headers)
        self.timeout = timeout
        self._conn: Optional[http.client.HTTPConnection] = None

    def _connect(self) -> http.client.HTTPConnection:
        if self.https:
            return http.client.HTTPSConnection(self.host, self.port, timeout=self.timeout, context=ssl.create_default_context())
        return http.client.HTTPConnection(self.host, self.port, timeout=self.timeout)

    def close(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass

    def request(self, method: str, path: str, body: Optional[bytes] = None, headers: Optional[Mapping[str, str]] = None) -> Tuple[int, Dict[str, str], bytes]:
        """One exchange; a stale keep-alive connection is replaced once without counting a retry."""
        h = dict(self.headers)
        if headers:
            h.update(headers)
        for attempt in (0, 1):
            reused = self._conn is not None
            if self._conn is None:
                self._conn = self._connect()
            conn = self._conn
            try:
                with context.suppressed():
                    conn.request(method, self.base_path + path, body=body, headers=h)
                    resp = conn.getresponse()
                    data = resp.read()
                resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                if resp.will_close:
                    self.close()
                return resp.status, resp_headers, data
            except (http.client.RemoteDisconnected, http.client.CannotSendRequest, http.client.BadStatusLine, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                self.close()
                if not reused or attempt:
                    raise
            except BaseException:
                self.close()
                raise
        raise ConnectionError("unreachable")  # pragma: no cover


def retry_after(value: Optional[str]) -> Optional[float]:
    """Seconds to wait from a ``Retry-After`` header (delta-seconds or HTTP-date), capped at 30 s."""
    if not value:
        return None
    value = value.strip()
    try:
        return min(MAX_RETRY_AFTER, max(0.0, float(value)))
    except ValueError:
        pass
    try:
        when = parsedate_to_datetime(value)
        return min(MAX_RETRY_AFTER, max(0.0, when.timestamp() - time.time()))
    except Exception:
        return None


def backoff(attempt: int) -> float:
    """0.5 s, 1 s, 2 s, ... (capped at 5 s) with +-25% jitter."""
    base = min(MAX_BACKOFF, 0.5 * (2 ** attempt))
    return base * (0.75 + random.random() * 0.5)


class _FlushRequest:
    __slots__ = ("event", "metrics")

    def __init__(self, metrics: bool) -> None:
        self.event = threading.Event()
        self.metrics = metrics


class Exporter:
    """Queues telemetry from application threads and ships it from one daemon thread."""

    def __init__(self, config: Any, resource_attrs: Mapping[str, Any], sampler: Any = None) -> None:
        self.config = config
        self.resource = dict(resource_attrs)
        self.sampler = sampler
        headers = {"Content-Type": "application/json", "User-Agent": USER_AGENT}
        headers.update(config.headers or {})
        if config.ingest_key:
            for k in [k for k in headers if k.lower() == "authorization"]:
                del headers[k]
            headers["Authorization"] = "Bearer " + config.ingest_key
        self._headers = headers
        self.batch_size = max(1, int(config.batch_size))
        self.max_spans = max(0, int(config.max_queue_spans))
        self.max_logs = max(0, int(config.max_queue_logs))
        self.max_retries = max(0, int(config.max_retries))
        self.flush_interval = float(config.flush_interval)
        self.metrics_interval = float(config.metrics_interval)
        self.collectors: List[MetricCollector] = []
        self.on_fork: List[Callable[[], None]] = []
        #: Called at exit (and when a forked ``multiprocessing`` child ends) before the final flush.
        self.on_exit: List[Callable[[], None]] = []
        self._reset_state()

    def _reset_state(self) -> None:
        self.transport = Transport(self.config.endpoint, self._headers, float(self.config.export_timeout))
        self._lock = threading.Lock()
        self._cond = threading.Condition(self._lock)
        self._inline_lock = threading.Lock()
        self._spans: Deque[Any] = deque()
        self._logs: Deque[Dict[str, Any]] = deque()
        self._requests: List[_FlushRequest] = []
        self._wake = False
        self._thread: Optional[threading.Thread] = None
        self._thread_failed = False
        self._stopping = False
        self._closed = False
        self._deadline: Optional[float] = None
        self._interrupt = threading.Event()
        now = time.monotonic()
        self._last_spans = now
        self._last_logs = now
        self._next_metrics = now + self.metrics_interval
        self._metrics_start = time.time_ns()
        # self-metrics (deltas since the last metrics export)
        self.spans_exported = 0
        self.spans_dropped = 0
        self.logs_exported = 0
        self.logs_dropped = 0
        self.export_errors = 0
        # totals (for tests and ``opsvorn-run --check``)
        self.totals: Dict[str, int] = {"spans": 0, "logs": 0, "metrics": 0, "errors": 0, "requests": 0}
        self.last_status: Optional[int] = None
        self.last_error: Optional[str] = None

    # ------------------------------------------------------------------------- producer side

    def add_span(self, span: Any) -> None:
        if self._closed:
            self.spans_dropped += 1
            return
        q = self._spans
        if len(q) >= self.max_spans:
            self.spans_dropped += 1
            return
        q.append(span)
        if self._thread is None:
            self._start()
        if len(q) >= self.batch_size and not self._wake:
            self._notify()

    def add_log(self, record: Dict[str, Any]) -> None:
        if self._closed:
            self.logs_dropped += 1
            return
        q = self._logs
        if len(q) >= self.max_logs:
            self.logs_dropped += 1
            return
        q.append(record)
        if self._thread is None:
            self._start()
        if len(q) >= self.batch_size and not self._wake:
            self._notify()

    def _notify(self) -> None:
        with self._cond:
            self._wake = True
            self._cond.notify()

    def start(self) -> None:
        """Starts the worker now (metrics are exported even when no span is created)."""
        if self._thread is None:
            self._start()

    def _start(self) -> None:
        with self._lock:
            if self._thread is not None or self._closed or self._thread_failed:
                return
            try:
                t = context.internal_thread(self._run, "opsvorn-exporter")
                t.start()
                self._thread = t
            except Exception:
                # e.g. "can't create new thread at interpreter shutdown": flush() sends inline
                self._thread_failed = True
                _log.debug("exporter thread could not start; exporting synchronously")

    # ----------------------------------------------------------------------------- worker

    def _run(self) -> None:
        while True:
            with self._cond:
                if not (self._wake or self._requests or self._stopping):
                    self._cond.wait(self._sleep_time())
                self._wake = False
                requests, self._requests = self._requests, []
                stopping = self._stopping
            try:
                self._cycle(force=bool(requests) or stopping, metrics=stopping or any(r.metrics for r in requests))
                # at exit, also send what other threads ended meanwhile, within the shutdown budget
                while stopping and (self._spans or self._logs) and time.monotonic() < (self._deadline or 0.0):
                    self._cycle(force=True, poll=False)
            except Exception:
                _log.exception("export cycle failed")
            for r in requests:
                r.event.set()
            if stopping:
                self.transport.close()
                return

    def _sleep_time(self) -> float:
        now = time.monotonic()
        due = min(self._last_spans + self.flush_interval, self._last_logs + self.flush_interval, self._next_metrics)
        sampler = self.sampler
        if sampler is not None and getattr(sampler, "remote_enabled", False):
            due = min(due, getattr(sampler, "next_poll", due))
        return max(0.05, due - now)

    def _cycle(self, force: bool = False, metrics: bool = False, poll: bool = True) -> None:
        now = time.monotonic()
        spans_due = force or now - self._last_spans >= self.flush_interval
        if spans_due:
            self._last_spans = now
        if spans_due or len(self._spans) >= self.batch_size:
            self._drain(self._spans, "spans", partial=spans_due)
        logs_due = force or now - self._last_logs >= self.flush_interval
        if logs_due:
            self._last_logs = now
        if logs_due or len(self._logs) >= self.batch_size:
            self._drain(self._logs, "logs", partial=logs_due)
        if metrics or now >= self._next_metrics:
            self._next_metrics = time.monotonic() + self.metrics_interval
            self._export_metrics()
        sampler = self.sampler
        if poll and sampler is not None and not self._stopping:
            try:
                if sampler.due():
                    sampler.poll(self.fetch)
            except Exception:
                _log.exception("remote sampling poll failed")

    def _drain(self, q: Deque[Any], kind: str, partial: bool) -> None:
        """Sends what is queued now in full batches, plus the remainder when ``partial``. Items
        queued meanwhile wait for the next cycle: under steady load, chasing them would send a
        stream of small batches."""
        pending = len(q)
        while pending >= self.batch_size or (partial and pending > 0):
            batch: List[Any] = []
            try:
                while len(batch) < min(pending, self.batch_size):
                    batch.append(q.popleft())
            except IndexError:
                pending = 0
            pending -= len(batch)
            if batch:
                self._send(kind, batch)

    # ------------------------------------------------------------------------------ sending

    def _encode(self, kind: str, items: Sequence[Any]) -> Dict[str, Any]:
        if kind == "spans":
            return otlp.encode_spans(self.resource, items)
        if kind == "logs":
            return otlp.encode_logs(self.resource, items)
        return otlp.encode_metrics(self.resource, items)

    def _count(self, kind: str, exported: int = 0, dropped: int = 0) -> None:
        if kind == "spans":
            self.spans_exported += exported
            self.spans_dropped += dropped
        elif kind == "logs":
            self.logs_exported += exported
            self.logs_dropped += dropped
        if exported:
            self.totals[kind] = self.totals.get(kind, 0) + exported

    def _items(self, kind: str, items: Sequence[Any]) -> int:
        if kind == "metrics":
            return sum(len(m) for _s, m in items)
        return len(items)

    def _send(self, kind: str, items: Sequence[Any]) -> bool:
        """Delivers one batch; returns True when Opsvorn accepted it."""
        try:
            body = gzip.compress(otlp.dumps(self._encode(kind, items)), 6, mtime=0)
        except Exception:
            _log.exception("encoding %s failed", kind)
            self._count(kind, dropped=self._items(kind, items))
            return False
        path = "/v1/traces" if kind == "spans" else "/v1/" + kind
        attempt = 0
        while True:
            status = 0
            resp_headers: Dict[str, str] = {}
            data = b""
            try:
                self.totals["requests"] += 1
                status, resp_headers, data = self.transport.request("POST", path, body, {"Content-Encoding": "gzip"})
                self.last_status = status
            except Exception as e:
                self.last_error = "%s: %s" % (type(e).__name__, e)
                _log.debug("export of %d %s failed: %s", self._items(kind, items), kind, self.last_error)
            if 200 <= status < 300:
                rejected = _rejected(kind, data)
                n = self._items(kind, items)
                self._count(kind, exported=n - rejected, dropped=rejected)
                if rejected:
                    _log.debug("Opsvorn rejected %d of %d %s", rejected, n, kind)
                return True
            if status == 413 and kind != "metrics" and len(items) > 1:
                mid = len(items) // 2
                _log.debug("payload too large; splitting %d %s", len(items), kind)
                first = self._send(kind, items[:mid])
                second = self._send(kind, items[mid:])
                return first and second
            if status:
                self.last_error = "HTTP %d %s" % (status, _error_text(data))
            retryable = status == 0 or status in (408, 429) or status >= 500
            delay = retry_after(resp_headers.get("retry-after")) if status in (429, 503) else None
            if delay is None:
                delay = backoff(attempt)
            if self._interrupt.is_set():
                delay = 0.0  # shutting down: retry at once, bounded by the exit budget
            deadline = self._deadline
            if retryable and attempt < self.max_retries and (deadline is None or time.monotonic() + delay < deadline):
                attempt += 1
                _log.debug("retrying %s export in %.2fs (attempt %d, %s)", kind, delay, attempt, self.last_error)
                if delay:
                    self._interrupt.wait(delay)
                continue
            self.export_errors += 1
            self.totals["errors"] += 1
            self._count(kind, dropped=self._items(kind, items))
            _log.debug("dropped %d %s (%s)", self._items(kind, items), kind, self.last_error)
            return False

    def fetch(self, path: str, headers: Dict[str, str]) -> Tuple[int, Dict[str, str], bytes]:
        """GET on the Opsvorn endpoint (remote sampling); runs on the exporter thread."""
        return self.transport.request("GET", path, None, headers)

    # ----------------------------------------------------------------------------- metrics

    def _self_metrics(self, now_ns: int) -> List[Dict[str, Any]]:
        from . import trace

        self.spans_dropped += trace.take_dropped()
        values = (
            ("opsvorn.sdk.spans.exported", "spans_exported", "{span}"),
            ("opsvorn.sdk.spans.dropped", "spans_dropped", "{span}"),
            ("opsvorn.sdk.logs.exported", "logs_exported", "{log}"),
            ("opsvorn.sdk.logs.dropped", "logs_dropped", "{log}"),
            ("opsvorn.sdk.export.errors", "export_errors", "{error}"),
        )
        out: List[Dict[str, Any]] = []
        for name, attr, unit in values:
            v = getattr(self, attr)
            if v:
                setattr(self, attr, 0)
                out.append(
                    {
                        "name": name,
                        "unit": unit,
                        "sum": {
                            "aggregationTemporality": 1,
                            "isMonotonic": True,
                            "dataPoints": [{"startTimeUnixNano": str(self._metrics_start), "timeUnixNano": str(now_ns), "asInt": str(v)}],
                        },
                    }
                )
        return out

    def _export_metrics(self) -> None:
        scoped: List[Tuple[otlp.Scope, List[Dict[str, Any]]]] = []
        for collect in list(self.collectors):
            try:
                for scope, metrics in collect():
                    if metrics:
                        scoped.append((scope, metrics))
            except Exception:
                _log.exception("metric collection failed")
        now_ns = time.time_ns()
        own = self._self_metrics(now_ns)
        self._metrics_start = now_ns
        if own:
            scoped.append((SELF_SCOPE, own))
        if scoped:
            self._send("metrics", scoped)

    # ---------------------------------------------------------------------- flush / shutdown

    def flush(self, timeout: float = 5.0, metrics: bool = False) -> bool:
        """Sends everything queued so far; returns False when ``timeout`` expired first."""
        if self._thread is None:
            self._start()
        t = self._thread
        if t is None or not t.is_alive() or threading.current_thread() is t:
            return self._flush_inline(timeout, metrics)
        req = _FlushRequest(metrics)
        with self._cond:
            self._requests.append(req)
            self._cond.notify()
        return req.event.wait(max(0.0, timeout))

    def _flush_inline(self, timeout: float, metrics: bool) -> bool:
        if not self._inline_lock.acquire(timeout=max(0.0, timeout)):
            return False
        previous = self._deadline
        self._deadline = time.monotonic() + max(0.0, timeout)
        try:
            with context.suppressed():
                self._cycle(force=True, metrics=metrics, poll=False)
        except Exception:
            _log.exception("inline flush failed")
        finally:
            self._deadline = previous
            self._inline_lock.release()
        return not self._spans and not self._logs

    def shutdown(self, timeout: Optional[float] = None) -> bool:
        """Final flush (with metrics), then stops the worker. Safe to call more than once."""
        if self._closed:
            return True
        budget = float(self.config.shutdown_timeout if timeout is None else timeout)
        deadline = time.monotonic() + max(0.0, budget)
        self._deadline = deadline
        try:
            from . import trace

            trace.drain_open_groups()
        except Exception:
            pass
        t = self._thread
        ok = True
        if t is not None and t.is_alive() and threading.current_thread() is not t:
            with self._cond:
                self._stopping = True
                self._cond.notify()
            self._interrupt.set()
            t.join(max(0.0, deadline - time.monotonic()))
            ok = not t.is_alive()
        else:
            self._stopping = True
            ok = self._flush_inline(max(0.0, deadline - time.monotonic()), True)
            self.transport.close()
        self._closed = True
        return ok

    def after_fork_in_child(self) -> None:
        """The parent's thread, socket and queued items stay with the parent; the child gets its
        own worker (started now when metrics are collected, otherwise with the first span)."""
        self._reset_state()
        for fn in list(self.on_fork):
            try:
                fn()
            except Exception:
                _log.exception("fork handler failed")
        if self.collectors:
            self._start()


def _rejected(kind: str, data: bytes) -> int:
    """Items rejected in an OTLP partial-success response."""
    if not data or len(data) > 65536 or kind == "metrics":
        return 0
    try:
        body = json.loads(data.decode("utf-8"))
        partial = body.get("partialSuccess") or body.get("partial_success") or {}
        key = "rejectedSpans" if kind == "spans" else "rejectedLogRecords"
        return max(0, int(partial.get(key) or 0))
    except Exception:
        return 0


def _error_text(data: bytes) -> str:
    """A failed export's response body for messages: the JSON ``message`` (or ``error``) if any."""
    text = data[:4096].decode("utf-8", "replace").strip()
    try:
        body = json.loads(text)
    except ValueError:
        return text[:200]
    if isinstance(body, dict):
        for key in ("message", "error"):
            value = body.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:300]
    return text[:200]


_instance: Optional[Exporter] = None
_atexit_registered = False


def install(exporter: Exporter) -> None:
    """Makes ``exporter`` the process exporter: exit flush and fork handling."""
    global _instance, _atexit_registered
    _instance = exporter
    if not _atexit_registered:
        _atexit_registered = True
        atexit.register(_at_exit)
        if hasattr(os, "register_at_fork"):
            os.register_at_fork(after_in_child=_after_fork_in_child)
        if sys.platform == "darwin":
            # The first look-up of a name sets up the resolver. A process forked while a thread of the SDK
            # does that would crash at its own first connection.
            try:
                socket.getaddrinfo("localhost", 80)
            except OSError:
                pass
    if "multiprocessing.util" in sys.modules:
        register_multiprocessing()


class _ForkToken:
    """Weak-referenceable owner for the multiprocessing after-fork registration."""


_mp_token: Optional[_ForkToken] = None


def register_multiprocessing() -> None:
    """``multiprocessing`` children started with "fork" end with ``os._exit()`` (no ``atexit``):
    flush them from a multiprocessing finalizer instead (registered once per process)."""
    global _mp_token
    if _mp_token is not None:
        return
    try:
        from multiprocessing import util

        _mp_token = _ForkToken()
        util.register_after_fork(_mp_token, _mp_child)
    except Exception:
        _log.exception("multiprocessing hook failed")


def _mp_child(_token: Any) -> None:
    from multiprocessing import util

    util.Finalize(None, _at_exit, exitpriority=100)


def current() -> Optional[Exporter]:
    return _instance


def uninstall() -> None:
    global _instance
    _instance = None


def _at_exit() -> None:
    exp = _instance
    if exp is not None:
        start = time.monotonic()
        for fn in list(exp.on_exit):
            try:
                fn()
            except Exception:
                pass
        try:
            exp.shutdown(max(0.0, float(exp.config.shutdown_timeout) - (time.monotonic() - start)))
        except Exception:
            pass


def _after_fork_in_child() -> None:
    exp = _instance
    if exp is not None:
        try:
            exp.after_fork_in_child()
        except Exception:
            pass
