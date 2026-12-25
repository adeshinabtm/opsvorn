"""Active-span context on ``contextvars``, carried into threads and thread pools.

asyncio tasks copy the context natively. New threads normally start with an empty context, so
``threading.Thread`` and ``ThreadPoolExecutor.submit`` are patched to carry only the active span
(never the app's other context variables, which would change app behaviour).

While the profiler runs, the span each thread activates is also recorded per thread id: another
thread cannot read a thread's context variables, and the profiler labels samples with the span.
For threads running an asyncio event loop the loop is recorded instead (its tasks interleave, so
the profiler reads the span from the context of the task the loop is running).
"""

from __future__ import annotations

import sys
import threading
from contextlib import contextmanager
from contextvars import ContextVar, Token
from typing import Any, Callable, Dict, Iterator, Optional

_current: ContextVar[Any] = ContextVar("opsvorn_current_span", default=None)
_suppressed: ContextVar[bool] = ContextVar("opsvorn_suppressed", default=False)
_client: ContextVar[bool] = ContextVar("opsvorn_http_client", default=False)

_patched = False
_tracking = False
_thread_spans: Dict[int, Any] = {}
_loop_threads: Dict[int, Any] = {}
_get_ident = threading.get_ident


def get_current() -> Any:
    return _current.get()


def set_current(span: Any) -> Token:
    token = _current.set(span)
    if _tracking:
        _note(span)
    return token


def reset_current(token: Token) -> None:
    try:
        _current.reset(token)
    except (ValueError, RuntimeError):
        # The token belongs to another context (span ended in a different task/thread).
        pass
    if _tracking:
        _note(_current.get())


def after_reset() -> None:
    """Records the thread's span after code outside this module reset ``_current``."""
    if _tracking:
        _note(_current.get())


def _note(span: Any) -> None:
    tid = _get_ident()
    loop = None
    events = sys.modules.get("asyncio.events")
    if events is not None:
        try:
            loop = events._get_running_loop()
        except Exception:
            loop = None
    if loop is None:
        if tid in _loop_threads:
            _loop_threads.pop(tid, None)
        _thread_spans[tid] = span
    else:
        if _loop_threads.get(tid) is not loop:
            _loop_threads[tid] = loop
        if tid in _thread_spans:
            _thread_spans.pop(tid, None)


def _forget(tid: int) -> None:
    _thread_spans.pop(tid, None)
    _loop_threads.pop(tid, None)


def track_threads(on: bool) -> None:
    """Starts or stops recording the span each thread activates (for the profiler)."""
    global _tracking
    _tracking = on
    _thread_spans.clear()
    _loop_threads.clear()


def thread_spans() -> Dict[int, Any]:
    """A snapshot of thread id → the span that thread last made current (while tracking)."""
    return dict(_thread_spans)


def loop_threads() -> Dict[int, Any]:
    """A snapshot of thread id → the asyncio event loop that thread was running when it last
    activated a span (while tracking)."""
    return dict(_loop_threads)


def forget_threads(alive: Any) -> None:
    """Drops the entries of threads that are no longer in ``alive``."""
    # list() snapshots the keys atomically; other threads keep adding entries meanwhile.
    for tid in [t for t in list(_thread_spans) if t not in alive] + [t for t in list(_loop_threads) if t not in alive]:
        _forget(tid)


def is_suppressed() -> bool:
    return _suppressed.get()


@contextmanager
def suppressed() -> Iterator[None]:
    """Disables instrumentation in this context (used by the SDK's own network calls)."""
    token = _suppressed.set(True)
    try:
        yield
    finally:
        _suppressed.reset(token)


def suppress_current_thread() -> None:
    _suppressed.set(True)


def in_client_span() -> bool:
    return _client.get()


def set_client(flag: bool) -> Token:
    return _client.set(flag)


def reset_client(token: Token) -> None:
    try:
        _client.reset(token)
    except (ValueError, RuntimeError):
        pass


def bind(span: Any, fn: Callable[..., Any]) -> Callable[..., Any]:
    """Returns ``fn`` wrapped to run with ``span`` active."""

    def run_with_span(*args: Any, **kwargs: Any) -> Any:
        token = set_current(span)
        try:
            return fn(*args, **kwargs)
        finally:
            reset_current(token)

    return run_with_span


def patch_threads() -> None:
    """Carries the active span into new threads and thread-pool tasks (idempotent)."""
    global _patched
    if _patched:
        return
    _patched = True
    thread_cls = threading.Thread
    orig_start = thread_cls.start
    orig_inner = getattr(thread_cls, "_bootstrap_inner", None)

    def start(self: threading.Thread, *args: Any, **kwargs: Any) -> Any:
        try:
            span = _current.get()
            if span is not None and not getattr(self, "_opsvorn_internal", False):
                self._opsvorn_parent = span  # type: ignore[attr-defined]
        except Exception:
            pass
        return orig_start(self, *args, **kwargs)

    start.__wrapped__ = orig_start  # type: ignore[attr-defined]
    thread_cls.start = start  # type: ignore[assignment]

    if orig_inner is not None:

        def _bootstrap_inner(self: threading.Thread) -> Any:
            try:
                span = self.__dict__.pop("_opsvorn_parent", None)
                if span is not None:
                    set_current(span)
            except Exception:
                pass
            try:
                return orig_inner(self)
            finally:
                try:
                    if _tracking:
                        _forget(_get_ident())
                except Exception:
                    pass

        _bootstrap_inner.__wrapped__ = orig_inner  # type: ignore[attr-defined]
        thread_cls._bootstrap_inner = _bootstrap_inner  # type: ignore[attr-defined]

    from . import integrations

    integrations.when_imported("concurrent.futures.thread", _patch_thread_pool)


def _patch_thread_pool(module: Any) -> None:
    pool_cls = module.ThreadPoolExecutor
    orig_submit = pool_cls.submit
    if getattr(orig_submit, "_opsvorn_patched", False):
        return

    def submit(self: Any, fn: Callable[..., Any], /, *args: Any, **kwargs: Any) -> Any:
        # Tasks are bound even outside a span because workers are reused, and a worker started
        # by this call must not keep the caller's span as its own (it outlives the span).
        span = _current.get()
        task = bind(span, fn)
        if span is None:
            return orig_submit(self, task, *args, **kwargs)
        token = _current.set(None)
        try:
            return orig_submit(self, task, *args, **kwargs)
        finally:
            reset_current(token)

    submit.__wrapped__ = orig_submit  # type: ignore[attr-defined]
    submit._opsvorn_patched = True  # type: ignore[attr-defined]
    pool_cls.submit = submit  # type: ignore[assignment]


def internal_thread(target: Callable[[], None], name: str) -> threading.Thread:
    """Creates a daemon SDK thread that never inherits app spans and never traces itself."""

    def run() -> None:
        _suppressed.set(True)
        _current.set(None)
        target()

    t = threading.Thread(target=run, name=name, daemon=True)
    t._opsvorn_internal = True  # type: ignore[attr-defined]
    return t


def current_span_or_none() -> Optional[Any]:
    return _current.get()
