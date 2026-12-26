"""Runtime metrics (``runtime.python.*``), sampled by the exporter thread every 10 s.

Names follow Datadog's Python runtime metrics where they exist (``cpu.time.*``, ``cpu.percent``,
``cpu.ctx_switch.*``, ``gc.count.gen*``, ``mem.rss``, ``thread_count``; CPU times and context
switches are per-interval deltas like ddtrace reports them). Opsvorn adds GC collections per
generation, a GC pause histogram (``gc.callbacks``) and open file descriptors. Every point carries
``process.pid`` so the workers of a pre-fork server stay separate series.
"""

from __future__ import annotations

import gc
import os
import sys
import threading
import time
from collections import deque
from typing import Any, Deque, Dict, List, Optional, Tuple

from . import _log
from .metrics import ExpHistogram

SCOPE = ("opsvorn_sdk.runtime", "")
PREFIX = "runtime.python."

try:
    import resource as _resource
except ImportError:  # Windows
    _resource = None  # type: ignore[assignment]


def _cpu_times() -> Tuple[float, float, Optional[int], Optional[int]]:
    """(user s, system s, voluntary ctx switches, involuntary ctx switches)."""
    if _resource is not None:
        try:
            r = _resource.getrusage(_resource.RUSAGE_SELF)
            return r.ru_utime, r.ru_stime, r.ru_nvcsw, r.ru_nivcsw
        except Exception:
            pass
    t = os.times()
    return t.user, t.system, None, None


# ------------------------------------------------------------------------------- memory, threads


_page_size: Optional[int] = None
_darwin: Any = None


def _linux_rss() -> Optional[int]:
    global _page_size
    try:
        with open("/proc/self/statm", "rb") as f:
            pages = int(f.read().split()[1])
        if _page_size is None:
            _page_size = os.sysconf("SC_PAGE_SIZE")
        return pages * _page_size
    except Exception:
        return None


def _linux_threads() -> Optional[int]:
    try:
        with open("/proc/self/status", "rb") as f:
            for line in f:
                if line.startswith(b"Threads:"):
                    return int(line.split()[1])
    except Exception:
        pass
    return None


class _DarwinTaskInfo:
    """``proc_pidinfo(PROC_PIDTASKINFO)`` through ctypes: resident size and thread count."""

    def __init__(self) -> None:
        import ctypes

        class ProcTaskInfo(ctypes.Structure):
            _fields_ = [
                ("virtual_size", ctypes.c_uint64),
                ("resident_size", ctypes.c_uint64),
                ("total_user", ctypes.c_uint64),
                ("total_system", ctypes.c_uint64),
                ("threads_user", ctypes.c_uint64),
                ("threads_system", ctypes.c_uint64),
                ("policy", ctypes.c_int32),
                ("faults", ctypes.c_int32),
                ("pageins", ctypes.c_int32),
                ("cow_faults", ctypes.c_int32),
                ("messages_sent", ctypes.c_int32),
                ("messages_received", ctypes.c_int32),
                ("syscalls_mach", ctypes.c_int32),
                ("syscalls_unix", ctypes.c_int32),
                ("csw", ctypes.c_int32),
                ("threadnum", ctypes.c_int32),
                ("numrunning", ctypes.c_int32),
                ("priority", ctypes.c_int32),
            ]

        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)  # in the dyld shared cache
        fn = lib.proc_pidinfo
        fn.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_uint64, ctypes.c_void_p, ctypes.c_int]
        fn.restype = ctypes.c_int
        self._fn = fn
        self._info = ProcTaskInfo()
        self._size = ctypes.sizeof(ProcTaskInfo)
        self._ref = ctypes.byref(self._info)

    def read(self) -> Optional[Tuple[int, int]]:
        n = self._fn(os.getpid(), 4, 0, self._ref, self._size)  # 4 = PROC_PIDTASKINFO
        if n != self._size:
            return None
        return int(self._info.resident_size), int(self._info.threadnum)


def _darwin_info() -> Optional[Tuple[int, int]]:
    global _darwin
    if _darwin is False:
        return None
    try:
        if _darwin is None:
            _darwin = _DarwinTaskInfo()
        return _darwin.read()
    except Exception:
        _darwin = False
        _log.debug("macOS proc_pidinfo unavailable; RSS not reported")
        return None


def memory_and_threads() -> Tuple[Optional[int], int]:
    """(resident set size in bytes or None, OS thread count)."""
    if sys.platform.startswith("linux"):
        return _linux_rss(), _linux_threads() or threading.active_count()
    if sys.platform == "darwin":
        info = _darwin_info()
        if info is not None:
            return info[0], info[1] or threading.active_count()
    return None, threading.active_count()


def open_fds() -> Optional[int]:
    for path in ("/proc/self/fd", "/dev/fd"):
        if path == "/dev/fd" and sys.platform != "darwin":
            continue
        try:
            return max(0, len(os.listdir(path)) - 1)  # minus the descriptor listdir itself opened
        except Exception:
            continue
    return None


# ------------------------------------------------------------------------------------- collector


class RuntimeCollector:
    """Computes the interval's values; called by the exporter thread (``collect``)."""

    def __init__(self, pid_attribute: bool = True) -> None:
        self.pid_attribute = pid_attribute
        self._pauses: Deque[float] = deque(maxlen=20000)
        self._gc_start: Optional[float] = None
        self._installed = False
        self._reset_baselines()

    def _reset_baselines(self) -> None:
        self._at = time.monotonic()
        self._start_ns = time.time_ns()
        self._cpu = _cpu_times()
        self._gc_collections = self._collections()
        self._pauses.clear()
        self._gc_start = None

    @staticmethod
    def _collections() -> List[int]:
        try:
            return [int(s.get("collections", 0)) for s in gc.get_stats()][:3]
        except Exception:
            return []

    def install_gc_callback(self) -> None:
        if self._installed:
            return
        try:
            gc.callbacks.append(self._on_gc)
            self._installed = True
        except Exception:
            _log.exception("gc callback install failed")

    def uninstall(self) -> None:
        try:
            if self._on_gc in gc.callbacks:
                gc.callbacks.remove(self._on_gc)
        except Exception:
            pass
        self._installed = False

    def _on_gc(self, phase: str, info: Dict[str, Any]) -> None:
        # Runs inside the collector: no locks (the thread holding one may be the one collecting).
        if phase == "start":
            self._gc_start = time.perf_counter()
        elif phase == "stop":
            start = self._gc_start
            if start is not None:
                self._gc_start = None
                self._pauses.append((time.perf_counter() - start) * 1000.0)

    def after_fork(self) -> None:
        self._reset_baselines()

    def collect(self) -> List[Tuple[Tuple[str, str], List[Dict[str, Any]]]]:
        now_mono = time.monotonic()
        now_ns = time.time_ns()
        start_ns = self._start_ns
        elapsed = now_mono - self._at
        attrs: List[Dict[str, Any]] = [{"key": "process.pid", "value": {"intValue": str(os.getpid())}}] if self.pid_attribute else []
        out: List[Dict[str, Any]] = []

        def gauge(name: str, value: Optional[float], unit: str) -> None:
            if value is None:
                return
            point: Dict[str, Any] = {"timeUnixNano": str(now_ns), "attributes": attrs}
            if isinstance(value, int):
                point["asInt"] = str(value)
            else:
                point["asDouble"] = float(value)
            out.append({"name": PREFIX + name, "unit": unit, "gauge": {"dataPoints": [point]}})

        def count(name: str, value: int, unit: str) -> None:
            point = {"startTimeUnixNano": str(start_ns), "timeUnixNano": str(now_ns), "asInt": str(value), "attributes": attrs}
            out.append({"name": PREFIX + name, "unit": unit, "sum": {"aggregationTemporality": 1, "isMonotonic": True, "dataPoints": [point]}})

        user, system, vol, invol = _cpu_times()
        p_user, p_system, p_vol, p_invol = self._cpu
        self._cpu = (user, system, vol, invol)
        d_user = max(0.0, user - p_user)
        d_system = max(0.0, system - p_system)
        gauge("cpu.time.user", d_user, "s")
        gauge("cpu.time.sys", d_system, "s")
        if elapsed >= 0.5:
            gauge("cpu.percent", round((d_user + d_system) / elapsed * 100.0, 3), "%")
        if vol is not None and p_vol is not None:
            gauge("cpu.ctx_switch.voluntary", max(0, vol - p_vol), "{switch}")
        if invol is not None and p_invol is not None:
            gauge("cpu.ctx_switch.involuntary", max(0, invol - p_invol), "{switch}")

        rss, threads = memory_and_threads()
        gauge("mem.rss", rss, "By")
        gauge("thread_count", threads, "{thread}")
        if sys.platform.startswith("linux") or sys.platform == "darwin":
            gauge("open_file_descriptors", open_fds(), "{file_descriptor}")

        try:
            counts = gc.get_count()
        except Exception:
            counts = ()
        for i, c in enumerate(list(counts)[:3]):
            gauge("gc.count.gen%d" % i, int(c), "{object}")
        collections = self._collections()
        for i, c in enumerate(collections):
            prev = self._gc_collections[i] if i < len(self._gc_collections) else 0
            count("gc.collections.gen%d" % i, max(0, c - prev), "{collection}")
        self._gc_collections = collections

        pauses: List[float] = []
        q = self._pauses
        try:
            while q:
                pauses.append(q.popleft())
        except IndexError:
            pass
        if self._installed:
            total = sum(pauses)
            gauge("gc.pause.time", round(total, 6), "ms")
            if pauses:
                gauge("gc.pause.max", round(max(pauses), 6), "ms")
                h = ExpHistogram()
                for p in pauses:
                    h.record(p)
                out.append({"name": PREFIX + "gc.pause.duration", "unit": "ms", "exponentialHistogram": {"aggregationTemporality": 1, "dataPoints": [h.point(start_ns, now_ns, attrs)]}})

        self._at = now_mono
        self._start_ns = now_ns
        return [(SCOPE, out)]


def metric_names() -> List[str]:
    """Every metric the collector can emit (documentation and tests)."""
    names = [
        "cpu.time.user", "cpu.time.sys", "cpu.percent", "cpu.ctx_switch.voluntary", "cpu.ctx_switch.involuntary",
        "mem.rss", "thread_count", "open_file_descriptors", "gc.count.gen0", "gc.count.gen1", "gc.count.gen2",
        "gc.collections.gen0", "gc.collections.gen1", "gc.collections.gen2", "gc.pause.time", "gc.pause.max",
        "gc.pause.duration",
    ]
    return [PREFIX + n for n in names]


_collector: Optional[RuntimeCollector] = None


def enable() -> RuntimeCollector:
    global _collector
    if _collector is None:
        _collector = RuntimeCollector()
        _collector.install_gc_callback()
        if sys.platform == "darwin":
            _darwin_info()  # imports ctypes, which threads of the SDK must not do (exporter.py)
    return _collector


def collector() -> Optional[RuntimeCollector]:
    return _collector

