"""Vigil SDK for Python: traces, logs, metrics, errors and runtime metrics, sent to Vigil over OTLP.

Run the app under the launcher (no code changes)::

    VIGIL_INGEST_KEY=... VIGIL_SERVICE=checkout vigil-run gunicorn app:app

or start the SDK yourself, as early as possible::

    import vigil_sdk
    vigil_sdk.init(service="checkout", env="prod")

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
    "VigilHandler",
    "set_route",
    "VigilMiddleware",
    "VigilASGIMiddleware",
]

_LAZY = {
    "metrics": (".metrics", None),
    "correlation_fields": (".logs", "correlation_fields"),
    "VigilHandler": (".logs", "VigilHandler"),
    "set_route": (".integrations.web", "set_route"),
    "VigilMiddleware": (".integrations.web", "VigilMiddleware"),
    "VigilASGIMiddleware": (".integrations.web", "VigilASGIMiddleware"),
}


def __getattr__(name: str) -> Any:
    target = _LAZY.get(name)
    if target is None:
        raise AttributeError("module 'vigil_sdk' has no attribute %r" % name)
    import importlib

    module = importlib.import_module(target[0], __name__)
    return module if target[1] is None else getattr(module, target[1])


def __dir__() -> Any:
    return sorted(set(globals()) | set(_LAZY))
