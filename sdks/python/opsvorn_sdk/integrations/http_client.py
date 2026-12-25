"""``http.client`` (and so ``urllib.request``): one CLIENT span per request/response exchange."""

from __future__ import annotations

from typing import Any, Callable

from . import client
from ._patch import wrap


def _url(conn: Any, target: str, scheme: str) -> str:
    host = getattr(conn, "_tunnel_host", None) or conn.host
    port = getattr(conn, "_tunnel_port", None) if getattr(conn, "_tunnel_host", None) else conn.port
    return client.build_url(scheme, host, port, target)


def _make_putrequest(orig: Callable[..., Any], https_cls: Any) -> Callable[..., Any]:
    def putrequest(self: Any, method: str, url: str, *args: Any, **kwargs: Any) -> Any:
        stale = self.__dict__.pop("_opsvorn_span", None)
        if stale is not None:
            stale.end()
        result = orig(self, method, url, *args, **kwargs)
        if not client.should_trace():
            return result
        try:
            scheme = "https" if https_cls is not None and isinstance(self, https_cls) else "http"
            host = getattr(self, "_tunnel_host", None) or self.host
            port = getattr(self, "_tunnel_port", None) if getattr(self, "_tunnel_host", None) else self.port
            span = client.start(method, _url(self, url, scheme), host, port, "http.client")
            if span is None:
                return result
            self.__dict__["_opsvorn_span"] = span
            client.inject(span, self.putheader)
        except Exception:
            pass
        return result

    return putrequest


def _make_endheaders(orig: Callable[..., Any]) -> Callable[..., Any]:
    def endheaders(self: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            return orig(self, *args, **kwargs)
        except BaseException as exc:
            span = self.__dict__.pop("_opsvorn_span", None)
            if span is not None:
                client.fail(span, exc)
            raise

    return endheaders


def _make_getresponse(orig: Callable[..., Any]) -> Callable[..., Any]:
    def getresponse(self: Any, *args: Any, **kwargs: Any) -> Any:
        span = self.__dict__.pop("_opsvorn_span", None)
        if span is None:
            return orig(self, *args, **kwargs)
        try:
            response = orig(self, *args, **kwargs)
        except BaseException as exc:
            client.fail(span, exc)
            raise
        client.finish(span, getattr(response, "status", None))
        return response

    return getresponse


def patch(module: Any) -> None:
    conn = module.HTTPConnection
    https_cls = getattr(module, "HTTPSConnection", None)
    wrap(conn, "putrequest", lambda orig: _make_putrequest(orig, https_cls))
    wrap(conn, "endheaders", _make_endheaders)
    wrap(conn, "getresponse", _make_getresponse)
