"""httpx: ``Client.send`` and ``AsyncClient.send``."""

from __future__ import annotations

from typing import Any, Callable, Optional

from .. import context
from ..trace import Span
from . import client
from ._patch import wrap


def _start(request: Any) -> Optional[Span]:
    try:
        url = request.url
        span = client.start(request.method, client.clean_url(str(url)), url.host, url.port, "httpx")
        if span is not None and not client.has_propagation(request.headers):
            client.inject(span, request.headers.__setitem__)
        return span
    except Exception:
        return None


def _make_send(orig: Callable[..., Any]) -> Callable[..., Any]:
    def send(self: Any, request: Any, *args: Any, **kwargs: Any) -> Any:
        span = _start(request) if client.should_trace() else None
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


def _make_async_send(orig: Callable[..., Any]) -> Callable[..., Any]:
    async def send(self: Any, request: Any, *args: Any, **kwargs: Any) -> Any:
        span = _start(request) if client.should_trace() else None
        if span is None:
            return await orig(self, request, *args, **kwargs)
        token = context.set_client(True)
        try:
            response = await orig(self, request, *args, **kwargs)
        except BaseException as exc:
            client.fail(span, exc)
            raise
        finally:
            context.reset_client(token)
        client.finish(span, getattr(response, "status_code", None))
        return response

    return send


def patch(module: Any) -> None:
    wrap(module.Client, "send", _make_send)
    wrap(module.AsyncClient, "send", _make_async_send)
