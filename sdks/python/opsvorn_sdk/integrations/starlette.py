"""Starlette and FastAPI: request spans around the middleware stack, route templates and endpoints.

The app's ``build_middleware_stack`` result is wrapped in the ASGI middleware (so requests are
traced even without a server hook) and ``Route.handle`` names the span after the matched route
(``Mount`` prefixes included) with the endpoint's code origin.
"""

from __future__ import annotations

from typing import Any, Callable

from ..trace import Span
from . import web
from ._patch import wrap

MOUNT_KEY = "opsvorn.mount"


def _component(app: Any) -> str:
    try:
        for cls in type(app).__mro__:
            if cls.__module__ == "fastapi.applications":
                return "fastapi"
    except Exception:
        pass
    return "starlette"


def _make_build_middleware_stack(orig: Callable[..., Any]) -> Callable[..., Any]:
    def build_middleware_stack(self: Any, *args: Any, **kwargs: Any) -> Any:
        stack = orig(self, *args, **kwargs)
        if stack is None or isinstance(stack, web.OpsvornASGIMiddleware):
            return stack
        try:
            return web.OpsvornASGIMiddleware(stack, _component(self))
        except Exception:
            return stack

    return build_middleware_stack


def _describe(route: Any, scope: Any) -> None:
    span = scope.get(web.SPAN_KEY)
    if not isinstance(span, Span) or span.end_time is not None:
        return
    path = getattr(route, "path", None)
    if isinstance(path, str):
        web.apply_route(span, (scope.get(MOUNT_KEY) or "") + path)
    web.apply_origin(span, getattr(route, "endpoint", None), scope.get("method"))


def _make_route_handle(orig: Callable[..., Any]) -> Callable[..., Any]:
    async def handle(self: Any, scope: Any, receive: Any, send: Any) -> Any:
        try:
            if isinstance(scope, dict) and scope.get("type") == "http":
                _describe(self, scope)
        except Exception:
            pass
        return await orig(self, scope, receive, send)

    return handle


def _make_mount_handle(orig: Callable[..., Any]) -> Callable[..., Any]:
    async def handle(self: Any, scope: Any, receive: Any, send: Any) -> Any:
        try:
            path = getattr(self, "path", None)
            if isinstance(scope, dict) and scope.get("type") == "http" and isinstance(path, str) and path:
                scope[MOUNT_KEY] = (scope.get(MOUNT_KEY) or "") + path
        except Exception:
            pass
        return await orig(self, scope, receive, send)

    return handle


def patch(module: Any) -> None:
    wrap(module.Starlette, "build_middleware_stack", _make_build_middleware_stack)
    try:
        from starlette import routing
    except Exception:
        return
    if "handle" in getattr(routing.Route, "__dict__", {}):
        wrap(routing.Route, "handle", _make_route_handle)
    if "handle" in getattr(routing.Mount, "__dict__", {}):
        wrap(routing.Mount, "handle", _make_mount_handle)


def patch_fastapi(module: Any) -> None:
    fastapi = module.FastAPI
    if "build_middleware_stack" in fastapi.__dict__:
        wrap(fastapi, "build_middleware_stack", _make_build_middleware_stack)
    try:
        from fastapi import routing
    except Exception:
        return
    # APIRoute.handle can call the endpoint without going through Route.handle.
    if "handle" in getattr(routing.APIRoute, "__dict__", {}):
        wrap(routing.APIRoute, "handle", _make_route_handle)
