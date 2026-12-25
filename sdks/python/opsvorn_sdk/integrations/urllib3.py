"""urllib3: ``HTTPConnectionPool.urlopen`` (one span per call, retries and same-host redirects included)."""

from __future__ import annotations

from typing import Any, Callable

from .. import context
from . import client
from ._patch import wrap


def _make_urlopen(orig: Callable[..., Any]) -> Callable[..., Any]:
    def urlopen(self: Any, method: str, url: str, *args: Any, **kwargs: Any) -> Any:
        if not client.should_trace():
            return orig(self, method, url, *args, **kwargs)
        span = None
        try:
            scheme = getattr(self, "scheme", None) or "http"
            span = client.start(method, client.build_url(scheme, self.host, self.port, url), self.host, self.port, "urllib3")
            if span is not None:
                if len(args) >= 2:
                    headers = args[1]
                else:
                    headers = kwargs.get("headers")
                base = headers if headers is not None else getattr(self, "headers", None) or {}
                if not client.has_propagation(base):
                    copied = base.copy() if hasattr(base, "copy") else dict(base)
                    client.inject(span, copied.__setitem__)
                    if len(args) >= 2:
                        args = (args[0], copied) + tuple(args[2:])
                    else:
                        kwargs["headers"] = copied
        except Exception:
            pass
        if span is None:
            return orig(self, method, url, *args, **kwargs)
        token = context.set_client(True)
        try:
            response = orig(self, method, url, *args, **kwargs)
        except BaseException as exc:
            client.fail(span, exc)
            raise
        finally:
            context.reset_client(token)
        client.finish(span, getattr(response, "status", None))
        return response

    return urlopen


def patch(module: Any) -> None:
    wrap(module.HTTPConnectionPool, "urlopen", _make_urlopen)
