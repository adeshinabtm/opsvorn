"""Server spans shared by the web integrations: WSGI and ASGI middleware, routes and code origin.

Every server integration funnels into the same two middlewares. The outermost layer (a server
such as gunicorn or uvicorn, or the framework itself when no server hook ran) creates the request
span and marks the request (``environ`` / ``scope`` key ``opsvorn.span``); inner layers only enrich
it with the framework name, route template and the view's code origin.
"""

from __future__ import annotations

import functools
import linecache
import time
from contextvars import ContextVar, Token
from typing import Any, Callable, Dict, Iterable, Iterator, List, Mapping, Optional, Tuple

from .. import _log, context, frames, hooks, propagation, trace
from ..trace import Span, SpanKind, StatusCode

SPAN_KEY = "opsvorn.span"
GENERIC_COMPONENTS = ("wsgi", "asgi")
MAX_USER_AGENT = 512
MAX_QUERY = 1024

_server: ContextVar[Optional[Span]] = ContextVar("opsvorn_server_span", default=None)


def current_server_span() -> Optional[Span]:
    """The live server span of the request being handled in this context, if any."""
    span = _server.get()
    if isinstance(span, Span) and span.end_time is None:
        return span
    root = trace.entry_span()
    if isinstance(root, Span) and root.kind == SpanKind.SERVER and root.end_time is None:
        return root
    return None


def _restore(var: ContextVar, token: Optional[Token]) -> None:
    if token is None:
        return
    try:
        var.reset(token)
    except Exception:
        # Ended in another context (a server closing the body elsewhere): do not leak the span here.
        try:
            old = token.old_value
            var.set(None if old is Token.MISSING else old)
        except Exception:
            pass
    if var is context._current:
        context.after_reset()


def call_in_request(environ: Any, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Calls ``fn`` with the request's span current. For server code that runs after the app
    returned, such as gunicorn's access log, so its logs still join the request's trace."""
    span = environ.get(SPAN_KEY) if isinstance(environ, dict) else None
    if not isinstance(span, Span) or context._current.get() is span:
        return fn(*args, **kwargs)
    token, server_token = context.set_current(span), _server.set(span)
    try:
        return fn(*args, **kwargs)
    finally:
        _restore(context._current, token)
        _restore(_server, server_token)


def _outer_span(holder: Any) -> Optional[Span]:
    """The span an outer layer already created for this request (environ/scope mark, or a WSGI
    app served from inside an ASGI request, such as Starlette's ``WSGIMiddleware``)."""
    span = holder.get(SPAN_KEY) if isinstance(holder, dict) else None
    if isinstance(span, Span):
        return span
    span = _server.get()
    return span if isinstance(span, Span) and span.end_time is None else None


def _end_now(span: Span) -> int:
    perf = span._perf
    if perf is not None:
        return span.start_time + max(0, time.perf_counter_ns() - perf)
    return max(span.start_time, time.time_ns())


# ---------------------------------------------------------------------------------- attributes


def scrub_query(query: str) -> Optional[str]:
    """Keeps parameter names only: ``a=1&b=x`` becomes ``a=?&b=?`` (values are never recorded)."""
    if not query:
        return None
    out: List[str] = []
    for item in query.replace(";", "&").split("&"):
        if not item:
            continue
        if "=" in item:
            out.append(item.split("=", 1)[0][:64] + "=?")
        else:
            out.append("?")
    text = "&".join(out)
    return text[:MAX_QUERY] if text else None


def split_host(host: str) -> Tuple[Optional[str], Optional[int]]:
    host = host.strip()
    if not host:
        return None, None
    if host.startswith("["):
        end = host.find("]")
        if end > 0:
            rest = host[end + 1:]
            port = int(rest[1:]) if rest.startswith(":") and rest[1:].isdigit() else None
            return host[1:end].lower(), port
    if host.count(":") == 1:
        name, _, port_text = host.partition(":")
        return name.lower() or None, int(port_text) if port_text.isdigit() else None
    return host.lower(), None


def _forwarded_for(value: str) -> Optional[str]:
    for part in value.split(",")[0].split(";"):
        key, _, v = part.strip().partition("=")
        if key.lower() != "for" or not v:
            continue
        v = v.strip().strip('"')
        if v.startswith("["):
            end = v.find("]")
            return v[1:end] if end > 0 else v[1:]
        if v.count(":") == 1:
            v = v.split(":", 1)[0]
        return v or None
    return None


def client_address(get: Callable[[str], Optional[str]], peer: Optional[str]) -> Optional[str]:
    """The original client: ``X-Forwarded-For`` (first entry), ``X-Real-IP``, ``Forwarded``, then the peer."""
    try:
        xff = get("x-forwarded-for")
        if xff:
            first = xff.split(",")[0].strip()
            if first:
                return first[:64]
        real = get("x-real-ip")
        if real and real.strip():
            return real.strip()[:64]
        fwd = get("forwarded")
        if fwd:
            found = _forwarded_for(fwd)
            if found:
                return found[:64]
    except Exception:
        pass
    return peer


def _protocol_version(protocol: Any) -> Optional[str]:
    if not isinstance(protocol, str) or not protocol:
        return None
    return protocol.split("/", 1)[1] if "/" in protocol else protocol


def _base_attributes(
    method: str,
    path: str,
    scheme: Optional[str],
    query: Optional[str],
    host: Optional[str],
    fallback_host: Optional[str],
    fallback_port: Optional[int],
    peer: Optional[str],
    peer_port: Optional[int],
    get: Callable[[str], Optional[str]],
    protocol: Optional[str],
    component: str,
) -> Dict[str, Any]:
    attrs: Dict[str, Any] = {"http.request.method": method, "url.path": path or "/", "component": component}
    if scheme:
        attrs["url.scheme"] = scheme
    scrubbed = scrub_query(query) if query else None
    if scrubbed:
        attrs["url.query"] = scrubbed
    address, port = split_host(host) if host else (None, None)
    if address is None:
        address, port = fallback_host, fallback_port
    elif port is None and scheme in ("http", "https"):
        port = 443 if scheme == "https" else 80
    if address:
        attrs["server.address"] = address[:255]
    if port:
        attrs["server.port"] = port
    client = client_address(get, peer)
    if client:
        attrs["client.address"] = client
    if peer:
        attrs["network.peer.address"] = peer
    if peer_port:
        attrs["network.peer.port"] = peer_port
    ua = get("user-agent")
    if ua:
        attrs["user_agent.original"] = ua[:MAX_USER_AGENT]
    if protocol:
        attrs["network.protocol.version"] = protocol
    return attrs


def _parent_for(get: Callable[[str], Optional[str]]) -> Any:
    remote = propagation.extract_with(get)
    if remote is not None:
        return remote
    current = context.get_current()
    # A live span means the app is called in-process (tests, nested apps); otherwise start a trace.
    return current if isinstance(current, Span) and current.end_time is None else None


def start_server_span(attrs: Dict[str, Any], get: Callable[[str], Optional[str]]) -> Any:
    method = attrs.get("http.request.method") or "GET"
    return trace.start_span(str(method), SpanKind.SERVER, attrs, parent=_parent_for(get))


def set_status_code(span: Span, status: Any) -> None:
    try:
        code = int(status)
    except (TypeError, ValueError):
        return
    span.set_attribute("http.response.status_code", code)
    if code >= 500:
        span.set_status(StatusCode.ERROR)


def apply_route(span: Any, route: Any) -> None:
    """Sets ``http.route`` and renames the span ``METHOD route``."""
    if not isinstance(span, Span) or not isinstance(route, str) or not route:
        return
    route = route[:512]
    span.set_attribute("http.route", route)
    method = span.attributes.get("http.request.method")
    span.update_name("%s %s" % (method, route) if method else route)


def set_component(span: Any, component: str) -> None:
    """The outermost framework names the component (a mounted sub-app does not override it)."""
    if isinstance(span, Span) and component and component not in GENERIC_COMPONENTS:
        if span.attributes.get("component") in (None,) + GENERIC_COMPONENTS:
            span.set_attribute("component", component)


# ------------------------------------------------------------------------------------ code origin

_origin_cache: Dict[int, Tuple[Any, Optional[Dict[str, Any]]]] = {}
MAX_ORIGIN_CACHE = 2048


def _class_handler(cls: type, method: Optional[str], actions: Optional[Dict[str, Any]]) -> Any:
    if not method:
        return None
    name = method.lower()
    if actions is not None:
        name = actions.get(name) or (actions.get("get") if name == "head" else None)
        if not isinstance(name, str):
            return None
    handler = getattr(cls, name, None)
    if handler is None and name == "head":
        handler = getattr(cls, "get", None)
    return handler


def _resolve_callable(view: Any, method: Optional[str]) -> Any:
    fn = view
    for _ in range(20):
        if fn is None:
            return None
        try:
            if isinstance(fn, functools.partial):
                fn = fn.func
                continue
            code = getattr(fn, "__code__", None)
            view_class = getattr(fn, "view_class", None) or getattr(fn, "cls", None)
            if isinstance(view_class, type):
                actions = getattr(fn, "actions", None)  # Django REST framework viewsets
                fn, method = _class_handler(view_class, method, actions if isinstance(actions, dict) else None), None
                continue
            if isinstance(fn, type):  # class-based endpoints (Starlette HTTPEndpoint)
                fn, method = _class_handler(fn, method, None), None
                continue
            wrapped = getattr(fn, "__wrapped__", None)
            if wrapped is not None and wrapped is not fn:
                fn = wrapped
                continue
            func = getattr(fn, "__func__", None)
            if func is not None:
                fn = func
                continue
            if code is not None:
                return fn
            call = getattr(type(fn), "__call__", None)
            if call is not None and hasattr(call, "__code__"):
                fn = call
                continue
        except Exception:
            return None
        return None
    return None


def _def_line(filename: str, first: int) -> int:
    for lineno in range(first, first + 40):
        text = linecache.getline(filename, lineno)
        if not text:
            break
        stripped = text.lstrip()
        if stripped.startswith(("def ", "async def ")):
            return lineno
    return first


def _compute_origin(fn: Any, code: Any) -> Optional[Dict[str, Any]]:
    filename = code.co_filename
    if not filename or not frames.is_in_app(filename):
        return None  # framework/library handlers (Django's View.options) are not the app's code
    qualname = getattr(fn, "__qualname__", None) or getattr(code, "co_qualname", None) or code.co_name
    attrs: Dict[str, Any] = {
        "code.function": str(qualname),
        "code.file.path": filename,
        "code.line.number": _def_line(filename, code.co_firstlineno),
    }
    module = getattr(fn, "__module__", None)
    if isinstance(module, str):
        attrs["code.namespace"] = module
    rel = frames.relative_path(filename)
    if rel:
        attrs["opsvorn.code.path"] = rel
    return attrs


def code_origin(view: Any, method: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """``code.*`` attributes for the function that handles a route (computed once per function)."""
    try:
        fn = _resolve_callable(view, method)
        code = getattr(fn, "__code__", None)
        if code is None:
            return None
        cached = _origin_cache.get(id(code))
        if cached is not None and cached[0] is code:
            return cached[1]
        attrs = _compute_origin(fn, code)
        if len(_origin_cache) >= MAX_ORIGIN_CACHE:
            _origin_cache.clear()
        _origin_cache[id(code)] = (code, attrs)
        return attrs
    except Exception:
        return None


def apply_origin(span: Any, view: Any, method: Optional[str] = None) -> None:
    if not isinstance(span, Span) or view is None:
        return
    attrs = code_origin(view, method)
    if attrs:
        span.set_attributes(attrs)


def set_route(route: str, view: Any = None) -> None:
    """Names the current request's route (``/users/{id}``) and optionally its handler function.

    Use it with frameworks Opsvorn does not integrate with (plain WSGI/ASGI apps): the server span
    becomes ``GET /users/{id}`` instead of one span name per URL.
    """
    try:
        span = current_server_span()
        if span is None:
            return
        apply_route(span, route)
        if view is not None:
            apply_origin(span, view, span.attributes.get("http.request.method"))
    except Exception:
        pass


# ------------------------------------------------------------------------------------------ WSGI


def _wsgi_path(environ: Mapping[str, Any]) -> str:
    raw = str(environ.get("SCRIPT_NAME") or "") + str(environ.get("PATH_INFO") or "")
    try:
        return raw.encode("latin-1").decode("utf-8", "replace")
    except Exception:
        return raw


def wsgi_attributes(environ: Mapping[str, Any], component: str) -> Tuple[Dict[str, Any], Callable[[str], Optional[str]]]:
    get = propagation.environ_getter(environ)
    port_text = environ.get("SERVER_PORT")
    peer_port = environ.get("REMOTE_PORT")
    attrs = _base_attributes(
        method=str(environ.get("REQUEST_METHOD") or "GET").upper(),
        path=_wsgi_path(environ),
        scheme=environ.get("wsgi.url_scheme"),
        query=environ.get("QUERY_STRING"),
        host=environ.get("HTTP_HOST"),
        fallback_host=environ.get("SERVER_NAME"),
        fallback_port=int(port_text) if isinstance(port_text, str) and port_text.isdigit() else None,
        peer=environ.get("REMOTE_ADDR") or None,
        peer_port=int(peer_port) if isinstance(peer_port, str) and peer_port.isdigit() else None,
        get=get,
        protocol=_protocol_version(environ.get("SERVER_PROTOCOL")),
        component=component,
    )
    return attrs, get


class _WSGIRequest:
    """The request span is current only while app code runs: the app call, each body chunk and the
    body's ``close()``. Between those the server owns the thread, so a server or test client that
    never closes the body cannot leak the span into later work."""

    __slots__ = ("span", "done")

    def __init__(self, span: Span) -> None:
        self.span = span
        self.done = False

    def activate(self) -> Tuple[Token, Token]:
        return context.set_current(self.span), _server.set(self.span)

    @staticmethod
    def deactivate(tokens: Tuple[Token, Token]) -> None:
        _restore(context._current, tokens[0])
        _restore(_server, tokens[1])

    def fail(self, exc: BaseException) -> None:
        span = self.span
        try:
            if trace._should_record(exc):
                span.record_exception(exc, escaped=True)
                if "http.response.status_code" not in span.attributes:
                    set_status_code(span, 500)
        except Exception:
            pass

    def finish(self) -> None:
        if self.done:
            return
        self.done = True
        self.span.end()


class _Body:
    """Ends the request span once the body is exhausted or closed (whichever comes first)."""

    __slots__ = ("_result", "_request", "_closed")

    def __init__(self, result: Iterable[bytes], request: _WSGIRequest) -> None:
        self._result = result
        self._request = request
        self._closed = False

    def __iter__(self) -> Iterator[bytes]:
        request = self._request
        iterator: Optional[Iterator[bytes]] = None
        while True:
            tokens = request.activate()
            try:
                if iterator is None:
                    iterator = iter(self._result)
                chunk = next(iterator)
            except StopIteration:
                break
            except BaseException as exc:
                request.fail(exc)
                raise
            finally:
                request.deactivate(tokens)
            yield chunk
        self.close()  # everything was sent; servers call close() again, which is a no-op

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        request = self._request
        tokens = request.activate()
        try:
            close = getattr(self._result, "close", None)
            if close is not None:
                close()
        except BaseException as exc:
            request.fail(exc)
            raise
        finally:
            request.deactivate(tokens)
            request.finish()


class _SizedBody(_Body):
    """Same, for results with ``len()`` (servers use it to send ``Content-Length``)."""

    __slots__ = ()

    def __len__(self) -> int:
        return len(self._result)  # type: ignore[arg-type]


def call_wsgi(app: Callable[..., Any], environ: Dict[str, Any], start_response: Callable[..., Any], component: str) -> Any:
    """Runs a WSGI ``app`` inside a server span (or enriches the span an outer layer created)."""
    outer = _outer_span(environ)
    if outer is not None:
        set_component(outer, component)
        return app(environ, start_response)
    if not trace.is_enabled() or context.is_suppressed():
        return app(environ, start_response)
    try:
        attrs, get = wsgi_attributes(environ, component)
        span = start_server_span(attrs, get)
    except Exception:
        _log.exception("wsgi span failed")
        return app(environ, start_response)
    if not isinstance(span, Span):
        return app(environ, start_response)
    environ[SPAN_KEY] = span
    request = _WSGIRequest(span)

    def opsvorn_start_response(status: str, headers: Any, *exc_info: Any) -> Any:
        try:
            set_status_code(span, str(status)[:3])
        except Exception:
            pass
        return start_response(status, headers, *exc_info)

    tokens = request.activate()
    try:
        result = app(environ, opsvorn_start_response)
    except BaseException as exc:
        request.fail(exc)
        request.finish()
        raise
    finally:
        request.deactivate(tokens)
    try:
        file_wrapper = environ.get("wsgi.file_wrapper")
        if file_wrapper is not None and isinstance(file_wrapper, type) and isinstance(result, file_wrapper):
            request.finish()  # keep the server's sendfile() path
            return result
        return _SizedBody(result, request) if hasattr(result, "__len__") else _Body(result, request)
    except Exception:
        request.finish()
        return result


class OpsvornMiddleware:
    """WSGI middleware: ``app.wsgi_app = OpsvornMiddleware(app.wsgi_app)`` (not needed with ``opsvorn-run``)."""

    def __init__(self, app: Callable[..., Any], component: str = "wsgi") -> None:
        self.app = app
        self.component = component

    def __call__(self, environ: Dict[str, Any], start_response: Callable[..., Any]) -> Any:
        return call_wsgi(self.app, environ, start_response, self.component)

    def __getattr__(self, name: str) -> Any:
        if name in ("app", "component"):
            raise AttributeError(name)
        return getattr(self.app, name)


# ------------------------------------------------------------------------------------------ ASGI

_ASGI_HEADERS = frozenset(
    [b"host", b"user-agent", b"x-forwarded-for", b"x-real-ip", b"forwarded"] + [h.encode("ascii") for h in propagation.ALL_HEADERS]
)


def asgi_attributes(scope: Mapping[str, Any], component: str) -> Tuple[Dict[str, Any], Callable[[str], Optional[str]]]:
    headers: Dict[str, str] = {}
    for item in scope.get("headers") or ():
        try:
            key = item[0]
            if isinstance(key, str):
                key = key.encode("latin-1")
            key = key.lower()
            if key in _ASGI_HEADERS:
                value = item[1]
                text = value.decode("latin-1") if isinstance(value, (bytes, bytearray)) else str(value)
                name = key.decode("latin-1")
                headers[name] = headers[name] + "," + text if name in headers else text
        except Exception:
            continue
    get = headers.get
    client = scope.get("client") or (None, None)
    server = scope.get("server") or (None, None)
    query = scope.get("query_string") or b""
    try:
        query_text = query.decode("latin-1") if isinstance(query, (bytes, bytearray)) else str(query)
    except Exception:
        query_text = ""
    version = scope.get("http_version")
    attrs = _base_attributes(
        method=str(scope.get("method") or "GET").upper(),
        path=str(scope.get("path") or "/"),
        scheme=scope.get("scheme") or "http",
        query=query_text,
        host=get("host"),
        fallback_host=server[0] if len(server) > 0 else None,
        fallback_port=server[1] if len(server) > 1 else None,
        peer=client[0] if len(client) > 0 else None,
        peer_port=client[1] if len(client) > 1 else None,
        get=get,
        protocol=str(version) if version else None,
        component=component,
    )
    return attrs, get


class _ASGIRequest:
    __slots__ = ("span", "status", "completed_at", "ended")

    def __init__(self, span: Span) -> None:
        self.span = span
        self.status: Optional[int] = None
        self.completed_at: Optional[int] = None
        self.ended = False

    def on_message(self, message: Any) -> bool:
        """Returns True when ``message`` completes the response."""
        kind = message.get("type")
        if kind == "http.response.start":
            status = message.get("status")
            if isinstance(status, int):
                self.status = status
                set_status_code(self.span, status)
            return False
        return kind == "http.response.body" and not message.get("more_body", False)

    def complete(self) -> None:
        if self.ended or self.completed_at is not None:
            return
        self.completed_at = _end_now(self.span)
        # 5xx: keep the span open, the framework usually re-raises the exception right after the
        # error page (Starlette's ServerErrorMiddleware); it ends with the response time anyway.
        if self.status is None or self.status < 500:
            self.end()

    def fail(self, exc: BaseException) -> None:
        if not trace._should_record(exc):
            return
        if self.ended:
            # The response was already sent (a background task failed): report it in this trace.
            hooks.record_uncaught(exc, "asgi", parent=self.span)
            return
        try:
            self.span.record_exception(exc, escaped=True)
            if self.status is None:
                set_status_code(self.span, 500)
        except Exception:
            pass

    def end(self) -> None:
        if self.ended:
            return
        self.ended = True
        self.span.end(self.completed_at)


class OpsvornASGIMiddleware:
    """ASGI middleware: ``app = OpsvornASGIMiddleware(app)`` (not needed with ``opsvorn-run``)."""

    def __init__(self, app: Callable[..., Any], component: str = "asgi") -> None:
        self.app = app
        self.component = component

    def __getattr__(self, name: str) -> Any:
        if name in ("app", "component"):
            raise AttributeError(name)
        return getattr(self.app, name)

    async def __call__(self, scope: Any, receive: Any, send: Any) -> Any:
        if not isinstance(scope, dict) or scope.get("type") != "http":
            return await self.app(scope, receive, send)
        outer = _outer_span(scope)
        if outer is not None:
            set_component(outer, self.component)
            return await self.app(scope, receive, send)
        if not trace.is_enabled() or context.is_suppressed():
            return await self.app(scope, receive, send)
        try:
            attrs, get = asgi_attributes(scope, self.component)
            span = start_server_span(attrs, get)
        except Exception:
            _log.exception("asgi span failed")
            return await self.app(scope, receive, send)
        if not isinstance(span, Span):
            return await self.app(scope, receive, send)
        scope[SPAN_KEY] = span
        request = _ASGIRequest(span)
        token = context.set_current(span)
        server_token = _server.set(span)

        async def opsvorn_send(message: Any) -> None:
            completes = False
            try:
                completes = request.on_message(message)
            except Exception:
                pass
            await send(message)
            if completes:
                request.complete()

        try:
            return await self.app(scope, receive, opsvorn_send)
        except BaseException as exc:
            request.fail(exc)
            raise
        finally:
            request.end()
            _restore(context._current, token)
            _restore(_server, server_token)


def is_asgi_app(app: Any) -> bool:
    import inspect

    try:
        if inspect.iscoroutinefunction(app):
            return True
        call = getattr(type(app), "__call__", None)
        return call is not None and inspect.iscoroutinefunction(call)
    except Exception:
        return False
