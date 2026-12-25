"""Flask: request spans (``Flask.wsgi_app``), route templates, view code origin and handled errors."""

from __future__ import annotations

import functools
from typing import Any, Callable, Optional

from .. import trace
from . import web
from ._patch import wrap

_request: Any = None


def _current_request() -> Optional[Any]:
    global _request
    if _request is None:
        try:
            from flask.globals import request

            _request = request
        except Exception:
            return None
    try:
        return _request._get_current_object()
    except Exception:
        return None


def _make_wsgi_app(orig: Callable[..., Any]) -> Callable[..., Any]:
    def wsgi_app(self: Any, environ: Any, start_response: Any) -> Any:
        return web.call_wsgi(functools.partial(orig, self), environ, start_response, "flask")

    return wsgi_app


def _describe(app: Any) -> None:
    span = web.current_server_span()
    if span is None:
        return
    web.set_component(span, "flask")
    request = _current_request()
    rule = getattr(request, "url_rule", None) if request is not None else None
    if rule is None:
        return
    web.apply_route(span, getattr(rule, "rule", None))
    view = app.view_functions.get(getattr(rule, "endpoint", None))
    if view is not None:
        web.apply_origin(span, view, getattr(request, "method", None))


def _make_full_dispatch_request(orig: Callable[..., Any]) -> Callable[..., Any]:
    def full_dispatch_request(self: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            _describe(self)
        except Exception:
            pass
        return orig(self, *args, **kwargs)

    return full_dispatch_request


def _on_request_started(sender: Any, **_kwargs: Any) -> None:
    try:
        _describe(sender)
    except Exception:
        pass


def _connect_request_started() -> bool:
    """Prefers the ``request_started`` signal: unlike a wrapper it adds no frame to tracebacks."""
    try:
        from flask import signals

        if getattr(signals, "signals_available", True) is False:
            return False  # Flask < 2.3 without blinker
        signals.request_started.connect(_on_request_started, weak=False)
        return True
    except Exception:
        return False


def _make_handle_exception(orig: Callable[..., Any]) -> Callable[..., Any]:
    def handle_exception(self: Any, e: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            span = web.current_server_span()
            if span is not None and isinstance(e, BaseException) and trace._should_record(e):
                span.record_exception(e)
        except Exception:
            pass
        return orig(self, e, *args, **kwargs)

    return handle_exception


def patch(module: Any) -> None:
    flask = module.Flask
    wrap(flask, "wsgi_app", _make_wsgi_app)
    if not _connect_request_started():
        wrap(flask, "full_dispatch_request", _make_full_dispatch_request)
    wrap(flask, "handle_exception", _make_handle_exception)
