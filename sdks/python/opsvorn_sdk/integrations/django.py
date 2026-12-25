"""Django: a wrapper around the handler's middleware chain (installed by ``load_middleware``).

The wrapper sees every request after Django built it: it names the span after the resolved
route (``resolver_match.route``), records the view's code origin and creates the request span
itself when no server hook did (runserver, mod_wsgi, Daphne, the test client). Exceptions that
Django turns into 500 responses are recorded from the ``got_request_exception`` signal.
"""

from __future__ import annotations

import sys
from typing import Any, Callable, List, Optional, Tuple

from .. import _log, context, trace
from ..trace import Span
from . import web
from ._patch import wrap


def _request_span(request: Any) -> Optional[Span]:
    try:
        span = request.META.get(web.SPAN_KEY)
        if isinstance(span, Span):
            return span
        scope = getattr(request, "scope", None)
        span = scope.get(web.SPAN_KEY) if isinstance(scope, dict) else None
        if isinstance(span, Span):
            return span
    except Exception:
        pass
    return None


def _route(resolver_match: Any) -> Optional[str]:
    route = getattr(resolver_match, "route", None)
    if not isinstance(route, str):
        return None
    if route.startswith("^") or route.endswith("$") or any(c in route for c in "(\\["):
        route = _template(route)
    return "/" + route.lstrip("/")


def _template(pattern: str) -> str:
    """A regex route (``re_path``, ``url()``, Django REST framework routers) as a path template in
    the style of ``path()`` routes: ``^users/(?P<pk>[^/.]+)\\.(?P<format>[a-z0-9]+)/?$`` becomes
    ``users/<pk>.<format>/``. A raw pattern makes a poor span name, and its ``?`` reads as the
    start of a query string."""
    out: List[str] = []
    i, n = 0, len(pattern)
    while i < n:
        c = pattern[i]
        if c == "(":
            end = _group_end(pattern, i)
            body = pattern[i + 1 : end]
            i = _skip_quantifier(pattern, end + 1)
            if body.startswith("?P<") and ">" in body:
                out.append("<%s>" % body[3 : body.index(">")])
            elif body.startswith("?:"):
                inner = _template(body[2:])
                out.append("<var>" if "|" in inner else inner)
            elif not body.startswith("?"):  # (?=...), (?i) and other extensions add no text
                out.append("<var>")
        elif c == "[":
            i = _skip_quantifier(pattern, _class_end(pattern, i) + 1)
            out.append("<var>")
        elif c == "\\" and i + 1 < n:
            escaped = pattern[i + 1]
            i += 2
            if escaped in "dDwWsS":
                i = _skip_quantifier(pattern, i)
                out.append("<var>")
            elif not escaped.isalnum():
                out.append(escaped)  # \. \/ \- are literals; \A \Z \b are anchors
        elif c == "." and _skip_quantifier(pattern, i + 1) > i + 1:
            i = _skip_quantifier(pattern, i + 1)
            out.append("<var>")
        elif c in "^$":
            i += 1
        elif c in "?*+" or (c == "{" and _skip_quantifier(pattern, i) > i):
            i = _skip_quantifier(pattern, i)  # a quantifier on a literal: "/?" is an optional slash
        else:
            out.append(c)
            i += 1
    text = "".join(out)
    for repeated, single in (("<var><var>", "<var>"), ("//", "/")):
        while repeated in text:
            text = text.replace(repeated, single)
    return text


def _group_end(pattern: str, start: int) -> int:
    """Index of the ``)`` closing the group opened at ``start`` (``len(pattern)`` if unbalanced)."""
    depth, i = 0, start
    while i < len(pattern):
        c = pattern[i]
        if c == "\\":
            i += 2
            continue
        if c == "[":
            i = _class_end(pattern, i) + 1
            continue
        if c == "(":
            depth += 1
        elif c == ")":
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return len(pattern)


def _class_end(pattern: str, start: int) -> int:
    """Index of the ``]`` closing the character class opened at ``start``."""
    i = start + 1
    if i < len(pattern) and pattern[i] == "^":
        i += 1
    if i < len(pattern) and pattern[i] == "]":
        i += 1  # a leading "]" is a literal
    while i < len(pattern):
        if pattern[i] == "\\":
            i += 2
            continue
        if pattern[i] == "]":
            return i
        i += 1
    return len(pattern)


def _skip_quantifier(pattern: str, i: int) -> int:
    """Index after the quantifier (``?``, ``*``, ``+``, ``{m,n}``, lazy or possessive) at ``i``."""
    n = len(pattern)
    if i < n and pattern[i] in "?*+":
        i += 1
    elif i < n and pattern[i] == "{":
        close = pattern.find("}", i)
        if close < 0 or not all(ch.isdigit() or ch == "," for ch in pattern[i + 1 : close]) or close == i + 1:
            return i
        i = close + 1
    else:
        return i
    if i < n and pattern[i] in "?+":
        i += 1
    return i


def _describe(span: Span, request: Any, response: Any) -> None:
    try:
        web.set_component(span, "django")
        match = getattr(request, "resolver_match", None)
        if match is not None:
            web.apply_route(span, _route(match))
            web.apply_origin(span, getattr(match, "func", None), getattr(request, "method", None))
        status = getattr(response, "status_code", None)
        if status is not None:
            web.set_status_code(span, status)
    except Exception:
        pass


def _begin(request: Any) -> Tuple[Optional[Span], bool, Any, Any]:
    """Returns (span, created, current token, server token)."""
    span = _request_span(request)
    if span is not None:
        return span, False, None, None
    span = web.current_server_span()
    if span is not None:
        return span, False, None, None
    if not trace.is_enabled() or context.is_suppressed():
        return None, False, None, None
    try:
        attrs, get = web.wsgi_attributes(request.META, "django")
        path = getattr(request, "path", None)
        if isinstance(path, str) and path:
            attrs["url.path"] = path
        scheme = getattr(request, "scheme", None)
        if isinstance(scheme, str) and scheme:
            attrs["url.scheme"] = scheme
        span = web.start_server_span(attrs, get)
    except Exception:
        _log.exception("django span failed")
        return None, False, None, None
    if not isinstance(span, Span):
        return None, False, None, None
    try:
        request.META[web.SPAN_KEY] = span
    except Exception:
        pass
    return span, True, context.set_current(span), web._server.set(span)


def _finish(span: Span, created: bool, token: Any, server_token: Any) -> None:
    if not created:
        return
    try:
        span.end()
    finally:
        web._restore(context._current, token)
        web._restore(web._server, server_token)


def _fail(span: Span, exc: BaseException) -> None:
    try:
        if trace._should_record(exc):
            span.record_exception(exc, escaped=True)
            if "http.response.status_code" not in span.attributes:
                web.set_status_code(span, 500)
    except Exception:
        pass


def _wrap_chain(chain: Any, is_async: bool) -> Any:
    if chain is None or getattr(chain, "_opsvorn_wrapped", False):
        return chain
    if is_async:

        async def opsvorn_async_chain(request: Any) -> Any:
            span, created, token, server_token = _begin(request)
            if span is None:
                return await chain(request)
            response = None
            try:
                response = await chain(request)
                return response
            except BaseException as exc:
                _fail(span, exc)
                raise
            finally:
                _describe(span, request, response)
                _finish(span, created, token, server_token)

        wrapper: Any = opsvorn_async_chain
    else:

        def opsvorn_chain(request: Any) -> Any:
            span, created, token, server_token = _begin(request)
            if span is None:
                return chain(request)
            response = None
            try:
                response = chain(request)
                return response
            except BaseException as exc:
                _fail(span, exc)
                raise
            finally:
                _describe(span, request, response)
                _finish(span, created, token, server_token)

        wrapper = opsvorn_chain
    wrapper._opsvorn_wrapped = True  # type: ignore[attr-defined]
    wrapper.__wrapped__ = chain  # type: ignore[attr-defined]
    return wrapper


def _make_load_middleware(orig: Callable[..., Any]) -> Callable[..., Any]:
    def load_middleware(self: Any, *args: Any, **kwargs: Any) -> Any:
        result = orig(self, *args, **kwargs)
        try:
            is_async = bool(kwargs.get("is_async", args[0] if args else False))
            self._middleware_chain = _wrap_chain(self._middleware_chain, is_async)
        except Exception:
            pass
        return result

    return load_middleware


def _ensure_wrapped(handler: Any, is_async: bool) -> None:
    chain = getattr(handler, "_middleware_chain", None)
    if chain is not None and not getattr(chain, "_opsvorn_wrapped", False):
        handler._middleware_chain = _wrap_chain(chain, is_async)


def _make_get_response(orig: Callable[..., Any]) -> Callable[..., Any]:
    def get_response(self: Any, request: Any) -> Any:
        try:
            _ensure_wrapped(self, False)  # handlers built before Opsvorn was initialized
        except Exception:
            pass
        return orig(self, request)

    return get_response


def _make_get_response_async(orig: Callable[..., Any]) -> Callable[..., Any]:
    async def get_response_async(self: Any, request: Any) -> Any:
        try:
            _ensure_wrapped(self, True)
        except Exception:
            pass
        return await orig(self, request)

    return get_response_async


def _on_request_exception(sender: Any, request: Any = None, **kwargs: Any) -> None:
    try:
        exc = sys.exc_info()[1]
        if exc is None or not trace._should_record(exc):
            return
        span = (_request_span(request) if request is not None else None) or web.current_server_span()
        if span is not None:
            span.record_exception(exc)
    except Exception:
        pass


def patch(module: Any) -> None:
    handler = module.BaseHandler
    wrap(handler, "load_middleware", _make_load_middleware)
    wrap(handler, "get_response", _make_get_response)
    if "get_response_async" in handler.__dict__:
        wrap(handler, "get_response_async", _make_get_response_async)
    try:
        from django.core.signals import got_request_exception

        got_request_exception.connect(_on_request_exception, weak=False, dispatch_uid="opsvorn_sdk")
    except Exception:
        _log.debug("django: could not connect got_request_exception", exc_info=True)
