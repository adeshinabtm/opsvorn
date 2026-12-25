"""Wall-clock sampling profiler (``OPSVORN_PROFILING=true``).

A daemon thread samples the stack of every application thread with ``sys._current_frames()``
about 100 times a second. Samples are aggregated per stack, thread and active span, and every
``profiling_interval`` seconds (60 by default, and once more at exit) they are sent to Opsvorn's
Pyroscope-compatible endpoint, ``POST /ingest?name=<service>.wall{service_name=..,env=..,
version=..,host=..}&format=pprof&spyName=pyspy``, as a gzipped pprof profile with two sample
types: ``samples`` (count) and ``wall`` (nanoseconds of wall-clock time, measured between
samples). ``pyspy`` is the spy name Pyroscope servers, Opsvorn's included, read as the Python runtime.

Samples carry the labels Datadog's profilers use, so Opsvorn can show the code that ran during a
span (code hotspots) and per endpoint: ``span id`` and ``local root span id`` (numbers),
``trace endpoint`` (the local root span's name, e.g. ``GET /orders/<int:pk>/``), ``thread id``
and ``thread name``.

Another thread's context variables cannot be read, so while the profiler runs ``context``
records the span each thread activates (like ddtrace's thread span links) and samples are only
attributed to spans that are still open. Threads running an asyncio event loop are attributed
through the running task's context on Python 3.12+, and not at all on older versions (several
requests share the thread). The SDK's own threads are not sampled.
"""

from __future__ import annotations

import gzip
import sys
import threading
import time
from typing import Any, Dict, List, Mapping, Optional, Tuple
from urllib.parse import urlencode

from . import _log, context

SAMPLE_RATE = 100
PERIOD_NS = 1_000_000_000 // SAMPLE_RATE
#: Pyroscope servers (Opsvorn included) take the profile's runtime from the spy name; ``pyspy`` is Python.
SPY_NAME = "pyspy"
#: Deeper stacks keep their innermost frames under a "[truncated]" root frame.
MAX_DEPTH = 128
#: Distinct (stack, thread, span) entries per profile. Past it new samples lose their span labels,
#: and past ``MAX_KEYS * 5 // 4`` new stacks are dropped (counted in ``dropped``).
MAX_KEYS = 20_000

_TRUNCATED: Tuple[Any, int] = (None, 0)
_TASK_CONTEXT = sys.version_info >= (3, 12)

#: (location ids leaf first, thread id, thread name, span id, local root span id); 0 = no span.
Key = Tuple[Tuple[int, ...], int, str, int, int]

_lock = threading.Lock()
_profiler: Optional["Profiler"] = None


def start(config: Any, exporter: Any) -> Optional["Profiler"]:
    """Starts the process profiler (idempotent); ``exporter`` provides headers and fork hooks."""
    global _profiler
    if not hasattr(sys, "_current_frames"):
        _log.startup_line("profiling is not available on %s" % sys.implementation.name)
        return None
    with _lock:
        if _profiler is not None:
            return _profiler
        p = Profiler(config, exporter._headers)
        _profiler = p
        context.track_threads(True)
        p.start()
        exporter.on_fork.append(p.after_fork)
        exporter.on_exit.append(stop)
        return p


def stop(timeout: Optional[float] = None) -> None:
    """Stops sampling and sends what was collected since the last upload, waiting for the upload
    up to ``timeout`` seconds (by default half the shutdown budget, at most 1 s)."""
    global _profiler
    with _lock:
        p, _profiler = _profiler, None
    if p is not None:
        context.track_threads(False)
        if timeout is None:
            timeout = min(1.0, float(p.config.shutdown_timeout) / 2)
        p.stop(timeout)


def profiler() -> Optional["Profiler"]:
    return _profiler


class Profiler:
    """Samples application threads and uploads one profile per interval (one thread does both)."""

    def __init__(self, config: Any, headers: Mapping[str, str]) -> None:
        self.config = config
        h = {k: v for k, v in headers.items() if k.lower() != "content-type"}
        h["Content-Type"] = "application/octet-stream"
        self.headers = h
        self.labels = {"service_name": config.service, "env": config.env, "version": config.version, "host": config.hostname}
        self.upload_interval = max(1.0, float(config.profiling_interval))
        self.uploads = 0
        self.failures = 0
        self.stopped = False
        self._thread: Optional[threading.Thread] = None
        self._new_window()
        self._new_runtime_state()

    def _new_runtime_state(self) -> None:
        from .exporter import Transport

        self.transport = Transport(self.config.endpoint, self.headers, float(self.config.export_timeout))
        self._stop = threading.Event()

    def _new_window(self) -> None:
        self._locs: Dict[Tuple[Any, int], int] = {}
        self._loc_keys: List[Tuple[Any, int]] = []
        self._counts: Dict[Key, List[int]] = {}
        self._roots: Dict[int, str] = {}
        self._threads: Dict[int, Tuple[Any, Optional[str]]] = {}
        self._start_ns = time.time_ns()
        self.samples = 0
        self.dropped = 0

    # ------------------------------------------------------------------------------ lifecycle

    def start(self) -> None:
        t = context.internal_thread(self._run, "opsvorn-profiler")
        self._thread = t
        t.start()

    def stop(self, timeout: float) -> None:
        self.stopped = True
        self._stop.set()
        t = self._thread
        if t is not None and t is not threading.current_thread():
            t.join(max(0.0, timeout))

    def after_fork(self) -> None:
        """A forked child has no sampler thread: start a fresh one with empty data."""
        global _lock
        _lock = threading.Lock()
        if self.stopped or _profiler is not self:
            return
        self._thread = None
        self._new_window()
        self._new_runtime_state()
        context.forget_threads({threading.get_ident()})
        self.start()

    def _run(self) -> None:
        own = threading.get_ident()
        stop = self._stop
        interval = 1.0 / SAMPLE_RATE
        failed = False
        next_upload = time.monotonic() + self.upload_interval
        next_tick = time.monotonic() + interval
        last = time.perf_counter_ns()
        while True:
            delay = next_tick - time.monotonic()
            if stop.wait(delay if delay > 0 else 0):
                break
            now = time.perf_counter_ns()
            weight = min(now - last, 1_000_000_000)
            last = now
            try:
                self.sample(own, weight)
            except Exception:
                if not failed:
                    failed = True
                    _log.exception("profiler sampling failed")
            mono = time.monotonic()
            next_tick += interval
            if next_tick < mono:
                next_tick = mono + interval
            if mono >= next_upload:
                self._upload_quietly()
                next_upload = time.monotonic() + self.upload_interval
                next_tick = time.monotonic() + interval
                last = time.perf_counter_ns()
        self._upload_quietly()

    def _upload_quietly(self) -> None:
        try:
            self.upload()
        except Exception:
            _log.exception("profile upload failed")

    # ------------------------------------------------------------------------------ sampling

    def sample(self, own: int, weight: int) -> None:
        """Takes one sample of every thread but ``own``, worth ``weight`` ns of wall time."""
        frames = sys._current_frames()
        spans = context.thread_spans()
        loops = self._loop_spans()
        active = getattr(threading, "_active", {})
        locs = self._locs
        counts = self._counts
        threads = self._threads
        for tid, frame in frames.items():
            if tid == own:
                continue
            thread = active.get(tid)
            known = threads.get(tid)
            if known is None or known[0] is not thread:
                known = threads[tid] = (thread, _thread_name(thread, tid))
            name = known[1]
            if name is None:
                continue
            stack: List[int] = []
            append = stack.append
            f = frame
            depth = 0
            while f is not None and depth < MAX_DEPTH:
                key = (f.f_code, f.f_lineno)
                loc = locs.get(key)
                append(loc if loc is not None else self._location(key))
                f = f.f_back
                depth += 1
            if f is not None:
                loc = locs.get(_TRUNCATED)
                append(loc if loc is not None else self._location(_TRUNCATED))
            span = loops[tid] if tid in loops else spans.get(tid)
            span_id = root_id = 0
            if span is not None and getattr(span, "end_time", 0) is None:
                try:
                    root = span.local_root
                    span_id, root_id = span.span_id, root.span_id
                    if len(self._roots) < MAX_KEYS or root_id in self._roots:
                        self._roots[root_id] = root.name
                except Exception:
                    span_id = root_id = 0
            k: Key = (tuple(stack), tid, name, span_id, root_id)
            c = counts.get(k)
            if c is None:
                if span_id and len(counts) >= MAX_KEYS:
                    k = (k[0], tid, name, 0, 0)
                    c = counts.get(k)
                if c is None:
                    if len(counts) >= MAX_KEYS + MAX_KEYS // 4:
                        self.dropped += 1
                        continue
                    c = counts[k] = [0, 0]
            c[0] += 1
            c[1] += weight
            self.samples += 1

    def _location(self, key: Tuple[Any, int]) -> int:
        loc = len(self._loc_keys) + 1
        self._locs[key] = loc
        self._loc_keys.append(key)
        return loc

    def _loop_spans(self) -> Dict[int, Any]:
        """Thread id → span of the task running on that thread's event loop (None when unknown)."""
        loops = context.loop_threads()
        tasks = sys.modules.get("asyncio.tasks")
        current_task = getattr(tasks, "current_task", None) if tasks is not None else None
        if not loops or not _TASK_CONTEXT or current_task is None:
            return dict.fromkeys(loops)
        out: Dict[int, Any] = {}
        for tid, loop in loops.items():
            span = None
            try:
                # Reads the loop's running task from any thread (a dict on 3.12-3.13, thread states
                # on 3.14+); works for every loop that runs asyncio tasks, uvloop included.
                task = current_task(loop)
                if task is not None:
                    span = task.get_context().get(context._current)
            except Exception:
                span = None
            out[tid] = span
        return out

    # ------------------------------------------------------------------------------ upload

    def upload(self) -> bool:
        """Sends the samples collected since the last upload; returns True when Opsvorn took them."""
        counts, loc_keys, roots = self._counts, self._loc_keys, self._roots
        start_ns, end_ns, dropped = self._start_ns, time.time_ns(), self.dropped
        self._new_window()
        try:
            context.forget_threads(sys._current_frames())
        except Exception:
            pass
        if not counts:
            return False
        if dropped:
            _log.debug("profiler: %d samples dropped (more than %d distinct stacks)", dropped, MAX_KEYS)
        try:
            body = gzip.compress(encode(loc_keys, counts, roots, start_ns, end_ns), 6)
        except Exception:
            _log.exception("encoding the profile failed")
            return False
        query = urlencode(
            {
                "name": profile_name(self.labels),
                "from": start_ns // 1_000_000_000,
                "until": -(-end_ns // 1_000_000_000),
                "format": "pprof",
                "spyName": SPY_NAME,
                "sampleRate": SAMPLE_RATE,
            }
        )
        try:
            status, _, data = self.transport.request("POST", "/ingest?" + query, body)
        except Exception as e:
            self.failures += 1
            _log.debug("profile upload failed: %s", e)
            return False
        if status >= 300:
            self.failures += 1
            _log.debug("profile upload rejected: HTTP %d %s", status, data[:200].decode("utf-8", "replace"))
            return False
        self.uploads += 1
        _log.debug("profile sent: %d stacks, %d bytes", len(counts), len(body))
        return True


def _thread_name(thread: Any, tid: int) -> Optional[str]:
    """The name samples are labelled with; None for the SDK's own threads (not sampled)."""
    if thread is None:
        return "thread-%d" % tid
    if getattr(thread, "_opsvorn_internal", False):
        return None
    return str(thread.name)


def profile_name(labels: Mapping[str, Any]) -> str:
    """``<service>.wall{service_name=..,env=..,version=..,host=..}``: Pyroscope's application name.

    ``service_name``, ``env``, ``version`` and ``host`` are the labels Opsvorn reads as the profile's
    service, environment, version and host; any other label would become a tag.
    """
    pairs = ",".join("%s=%s" % (k, _clean(v)) for k, v in labels.items() if v)
    return "%s.wall{%s}" % (_clean(labels.get("service_name") or "unknown_service"), pairs)


def _clean(value: Any) -> str:
    text = str(value).strip()
    for ch in "{}=,\r\n":
        text = text.replace(ch, "_")
    return text


# ---------------------------------------------------------------------------------- pprof


def encode(
    loc_keys: List[Tuple[Any, int]],
    counts: Mapping[Key, List[int]],
    roots: Mapping[int, str],
    start_ns: int,
    end_ns: int,
) -> bytes:
    """A pprof ``Profile`` message (profile.proto) for the aggregated samples."""
    strings: List[str] = [""]
    index: Dict[str, int] = {"": 0}

    def s(text: str) -> int:
        i = index.get(text)
        if i is None:
            i = index[text] = len(strings)
            strings.append(text)
        return i

    out = bytearray()
    samples_t, wall_t, count_u, ns_u = s("samples"), s("wall"), s("count"), s("nanoseconds")
    _message(out, 1, _value_type(samples_t, count_u))
    _message(out, 1, _value_type(wall_t, ns_u))
    k_tid, k_thread, k_span, k_root, k_endpoint = s("thread id"), s("thread name"), s("span id"), s("local root span id"), s("trace endpoint")
    for (stack, tid, thread_name, span_id, root_id), (n, wall) in counts.items():
        m = bytearray()
        _packed(m, 1, stack)
        _packed(m, 2, (n, wall))
        _message(m, 3, _label(k_tid, num=tid))
        _message(m, 3, _label(k_thread, text=s(thread_name)))
        if span_id:
            _message(m, 3, _label(k_span, num=span_id))
            _message(m, 3, _label(k_root, num=root_id))
            endpoint = roots.get(root_id)
            if endpoint:
                _message(m, 3, _label(k_endpoint, text=s(endpoint)))
        _message(out, 2, m)
    functions: Dict[Any, int] = {}
    for loc_id, (code, line) in enumerate(loc_keys, 1):
        fid = functions.get(code)
        if fid is None:
            fid = functions[code] = len(functions) + 1
            f = bytearray()
            _field(f, 1, fid)
            if code is None:
                _field(f, 2, s("[truncated]"))
            else:
                _field(f, 2, s(getattr(code, "co_qualname", None) or code.co_name))
                _field(f, 3, s(code.co_name))
                _field(f, 4, s(code.co_filename))
                _field(f, 5, code.co_firstlineno)
            _message(out, 5, f)
        ln = bytearray()
        _field(ln, 1, fid)
        _field(ln, 2, line or 0)
        loc = bytearray()
        _field(loc, 1, loc_id)
        _message(loc, 4, ln)
        _message(out, 4, loc)
    for text in strings:
        _message(out, 6, text.encode("utf-8", "replace"))
    _field(out, 9, start_ns)
    _field(out, 10, max(0, end_ns - start_ns))
    _message(out, 11, _value_type(wall_t, ns_u))
    _field(out, 12, PERIOD_NS)
    _field(out, 14, wall_t)
    return bytes(out)


def _varint(out: bytearray, n: int) -> None:
    n &= 0xFFFFFFFFFFFFFFFF
    while n > 0x7F:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    out.append(n)


def _field(out: bytearray, field: int, n: int) -> None:
    if n:
        _varint(out, field << 3)
        _varint(out, n)


def _message(out: bytearray, field: int, data: Any) -> None:
    _varint(out, (field << 3) | 2)
    _varint(out, len(data))
    out += data


def _packed(out: bytearray, field: int, values: Any) -> None:
    buf = bytearray()
    for v in values:
        _varint(buf, v)
    _message(out, field, buf)


def _value_type(type_idx: int, unit_idx: int) -> bytearray:
    v = bytearray()
    _field(v, 1, type_idx)
    _field(v, 2, unit_idx)
    return v


def _label(key: int, text: int = 0, num: int = 0) -> bytearray:
    v = bytearray()
    _field(v, 1, key)
    _field(v, 2, text)
    _field(v, 3, num)
    return v
