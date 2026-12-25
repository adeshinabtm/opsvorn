"""Opsvorn SDK for Python: traces, logs, metrics, errors and runtime metrics, sent to Opsvorn over OTLP.

Run the app under the launcher (no code changes)::

    OPSVORN_INGEST_KEY=... OPSVORN_SERVICE=checkout opsvorn-run gunicorn app:app

or start the SDK yourself, as early as possible::

    import opsvorn_sdk
    opsvorn_sdk.init(service="checkout", env="prod")

Everything here is safe to call before ``init()`` and when the SDK is disabled: spans are no-ops
and metrics are dropped. The SDK never raises into the application.
"""

from __future__ import annotations

from typing import Any

from .propagation import extract, inject
from .sdk import config, flush, init, is_enabled, shutdown
from .trace import NOOP_SPAN, Span, SpanContext, SpanKind, StatusCode, current_span, entry_span, tracer
from .version import __version__

__all__ = [
    "__version__",
    "init",
    "flush",
    "shutdown",
    "config",
    "is_enabled",
    "tracer",
    "current_span",
    "entry_span",
    "Span",
    "SpanContext",
    "SpanKind",
    "StatusCode",
    "NOOP_SPAN",
    "inject",
    "extract",
    "metrics",
    "correlation_fields",
    "OpsvornHandler",
    "set_route",
    "OpsvornMiddleware",
    "OpsvornASGIMiddleware",
]

_LAZY = {
    "metrics": (".metrics", None),
    "correlation_fields": (".logs", "correlation_fields"),
    "OpsvornHandler": (".logs", "OpsvornHandler"),
    "set_route": (".integrations.web", "set_route"),
    "OpsvornMiddleware": (".integrations.web", "OpsvornMiddleware"),
    "OpsvornASGIMiddleware": (".integrations.web", "OpsvornASGIMiddleware"),
}


def __getattr__(name: str) -> Any:
    target = _LAZY.get(name)
    if target is None:
        raise AttributeError("module 'opsvorn_sdk' has no attribute %r" % name)
    import importlib

    module = importlib.import_module(target[0], __name__)
    return module if target[1] is None else getattr(module, target[1])


def __dir__() -> Any:
    return sorted(set(globals()) | set(_LAZY))
