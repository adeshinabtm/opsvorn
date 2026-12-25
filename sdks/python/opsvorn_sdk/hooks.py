"""Uncaught exceptions: ``sys.excepthook``, ``threading.excepthook`` and asyncio's loop handler.

An exception that escapes to one of these hooks and was not already recorded by a span is
recorded on a new ``uncaught_exception`` span (status ERROR, always kept), then the original hook
runs unchanged, so the traceback is printed and the exit code is the same as without the SDK.
The batch is flushed at exit (``atexit``) within the 2 s shutdown budget.
"""

from __future__ import annotations

import sys
import threading
from typing import Any, Dict, Mapping, Optional

from . import _log, errors, trace

SPAN_NAME = "uncaught_exception"

_installed = False
_orig_sys_hook: Any = None
_orig_thread_hook: Any = None
_orig_loop_handler: Any = None


def record_uncaught(exc: Optional[BaseException], origin: str, attributes: Optional[Mapping[str, Any]] = None, parent: Any = trace._CURRENT) -> None:
    """Records ``exc`` on an error span unless a span already recorded it (never raises)."""
    try:
        if exc is None or not trace.is_enabled() or not isinstance(exc, BaseException):
            return
        if isinstance(exc, (KeyboardInterrupt, SystemExit, GeneratorExit)) or errors.was_recorded(exc):
            return
        aio = sys.modules.get("asyncio")
        if aio is not None and isinstance(exc, aio.CancelledError):
            return
        attrs: Dict[str, Any] = {"opsvorn.error.origin": origin}
        if attributes:
            attrs.update({k: v for k, v in attributes.items() if v is not None})
        span = trace.start_span(SPAN_NAME, trace.SpanKind.INTERNAL, attrs, parent=parent)
        span.record_exception(exc, escaped=True)
        span.end()
    except Exception:
        _log.exception("recording uncaught exception failed")


def _sys_hook(exc_type: Any, exc: Any, tb: Any) -> None:
    record_uncaught(exc, "sys.excepthook")
    hook = _orig_sys_hook or sys.__excepthook__
    hook(exc_type, exc, tb)


def _thread_hook(args: Any) -> None:
    thread = getattr(args, "thread", None)
    name = getattr(thread, "name", None)
    if not getattr(thread, "_opsvorn_internal", False):
        record_uncaught(getattr(args, "exc_value", None), "threading.excepthook", {"thread.name": name})
    hook = _orig_thread_hook or getattr(threading, "__excepthook__", None)
    if hook is not None:
        hook(args)


def install() -> None:
    """Wraps the current hooks (idempotent); the wrapped hooks are always called."""
    global _installed, _orig_sys_hook, _orig_thread_hook
    if _installed:
        return
    _installed = True
    _orig_sys_hook = sys.excepthook
    _sys_hook.__wrapped__ = _orig_sys_hook  # type: ignore[attr-defined]
    sys.excepthook = _sys_hook
    if hasattr(threading, "excepthook"):
        _orig_thread_hook = threading.excepthook
        _thread_hook.__wrapped__ = _orig_thread_hook  # type: ignore[attr-defined]
        threading.excepthook = _thread_hook
    from . import integrations

    integrations.when_imported("asyncio.base_events", _patch_asyncio)


def _patch_asyncio(base_events: Any) -> None:
    """Records exceptions that reach the event loop's handler (e.g. a failed task never awaited)."""
    global _orig_loop_handler
    if not _installed or _orig_loop_handler is not None:
        return
    orig = base_events.BaseEventLoop.call_exception_handler
    _orig_loop_handler = orig

    def call_exception_handler(self: Any, ctx: Dict[str, Any]) -> Any:
        try:
            exc = ctx.get("exception") if isinstance(ctx, dict) else None
            if exc is not None:
                message = ctx.get("message")
                record_uncaught(exc, "asyncio", {"asyncio.message": str(message)[:500] if message else None}, parent=None)
        except Exception:
            pass
        return orig(self, ctx)

    call_exception_handler.__wrapped__ = orig  # type: ignore[attr-defined]
    base_events.BaseEventLoop.call_exception_handler = call_exception_handler  # type: ignore[assignment]


def uninstall() -> None:
    global _installed, _orig_loop_handler
    if not _installed:
        return
    _installed = False
    if sys.excepthook is _sys_hook and _orig_sys_hook is not None:
        sys.excepthook = _orig_sys_hook
    if hasattr(threading, "excepthook") and threading.excepthook is _thread_hook and _orig_thread_hook is not None:
        threading.excepthook = _orig_thread_hook
    if _orig_loop_handler is not None:
        base_events = sys.modules.get("asyncio.base_events")
        if base_events is not None:
            base_events.BaseEventLoop.call_exception_handler = _orig_loop_handler  # type: ignore[attr-defined]
        _orig_loop_handler = None
