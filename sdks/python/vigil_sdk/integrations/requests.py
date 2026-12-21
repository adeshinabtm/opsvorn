"""requests: ``Session.send`` (one span per call; redirects followed inside it are covered)."""

from __future__ import annotations

from typing import Any, Callable
from urllib.parse import urlsplit

from .. import context
from . import client
from ._patch import wrap


def _make_send(orig: Callable[..., Any]) -> Callable[..., Any]:
    def send(self: Any, request: Any, *args: Any, **kwargs: Any) -> Any:
        if not client.should_trace():
            return orig(self, request, *args, **kwargs)
        span = None
        try:
            url = str(request.url or "")
            parts = urlsplit(url)
            span = client.start(request.method, client.clean_url(url), parts.hostname, parts.port, "requests")
            if span is not None and request.headers is not None and not client.has_propagation(request.headers):
                client.inject(span, request.headers.__setitem__)
        except Exception:
            pass
        if span is None:
            return orig(self, request, *args, **kwargs)
        token = context.set_client(True)
        try:
            response = orig(self, request, *args, **kwargs)
        except BaseException as exc:
            client.fail(span, exc)
            raise
        finally:
            context.reset_client(token)
        client.finish(span, getattr(response, "status_code", None))
        return response

    return send


def patch(module: Any) -> None:
    wrap(module.Session, "send", _make_send)
