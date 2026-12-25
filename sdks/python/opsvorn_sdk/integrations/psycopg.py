"""psycopg 3: the cursor classes are pure Python, so their execute methods are patched in place.

``Cursor.execute`` also covers ``ClientCursor``, ``RawCursor`` and ``Connection.execute``; server
(named) cursors and the async classes have their own methods.
"""

from __future__ import annotations

from typing import Any, Callable, Optional, Tuple

from . import db
from ._patch import wrap


def _info(cursor: Any) -> Tuple[Optional[str], Optional[str], Any]:
    try:
        conn = cursor.connection
    except Exception:
        return None, None, None
    try:
        cached = conn.__dict__.get("_opsvorn_db")
    except Exception:
        cached = None
    if cached is not None:
        return cached
    try:
        info = conn.info
        cached = (info.dbname, info.host, info.port)
    except Exception:
        cached = (None, None, None)
    try:
        conn.__dict__["_opsvorn_db"] = cached
    except Exception:
        pass
    return cached


def _span(cursor: Any, query: Any) -> Any:
    if not db.should_trace():
        return None
    name, host, port = _info(cursor)

    def render(q: Any) -> Any:
        return q.as_string(cursor)

    return db.start("postgresql", db.statement_text(query, render), name, host, port, component="psycopg")


def _make_sync(orig: Callable[..., Any]) -> Callable[..., Any]:
    def method(self: Any, query: Any, *args: Any, **kwargs: Any) -> Any:
        span = _span(self, query)
        if span is None:
            return orig(self, query, *args, **kwargs)
        try:
            return orig(self, query, *args, **kwargs)
        except BaseException as exc:
            db.fail(span, exc)
            raise
        finally:
            span.end()

    return method


def _make_async(orig: Callable[..., Any]) -> Callable[..., Any]:
    async def method(self: Any, query: Any, *args: Any, **kwargs: Any) -> Any:
        span = _span(self, query)
        if span is None:
            return await orig(self, query, *args, **kwargs)
        try:
            return await orig(self, query, *args, **kwargs)
        except BaseException as exc:
            db.fail(span, exc)
            raise
        finally:
            span.end()

    return method


def patch(module: Any) -> None:
    for cls_name, methods, make in (
        ("Cursor", ("execute", "executemany"), _make_sync),
        ("ServerCursor", ("execute",), _make_sync),
        ("AsyncCursor", ("execute", "executemany"), _make_async),
        ("AsyncServerCursor", ("execute",), _make_async),
    ):
        cls = getattr(module, cls_name, None)
        if cls is None:
            continue
        for name in methods:
            if name in cls.__dict__:
                wrap(cls, name, make)
