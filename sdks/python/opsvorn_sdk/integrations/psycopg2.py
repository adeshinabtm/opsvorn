"""psycopg2: ``connect()`` gets a traced connection class whose cursors are traced subclasses.

psycopg2's connection and cursor are C types, so they are subclassed instead of patched. The
hook class sits right above the C connection in the MRO, after any ``connection_factory`` the app
passes (``DictConnection`` and friends keep choosing their cursor class).
"""

from __future__ import annotations

import threading
from typing import Any, Callable, Dict, Optional, Tuple

from . import db
from ._patch import wrap

_lock = threading.Lock()
_connection_classes: Dict[type, type] = {}
_cursor_classes: Dict[type, type] = {}
_ext: Any = None
_hook: Any = None


def _info(conn: Any) -> Tuple[Optional[str], Optional[str], Any]:
    cached = conn.__dict__.get("_opsvorn_db")
    if cached is None:
        try:
            info = conn.info
            cached = (info.dbname, info.host, info.port)
        except Exception:
            cached = (None, None, None)
        conn.__dict__["_opsvorn_db"] = cached
    return cached


def _span(cursor: Any, query: Any) -> Any:
    if not db.should_trace():
        return None
    try:
        conn = cursor.connection
        name, host, port = _info(conn)
    except Exception:
        name, host, port = None, None, None

    def render(q: Any) -> Any:
        return q.as_string(cursor)

    return db.start("postgresql", db.statement_text(query, render), name, host, port, component="psycopg2")


def _cursor_class(base: Any) -> Any:
    if not isinstance(base, type) or getattr(base, "_opsvorn_traced", False) or not issubclass(base, _ext.cursor):
        return base
    with _lock:
        cls = _cursor_classes.get(base)
        if cls is not None:
            return cls

        class TracedCursor(base):  # type: ignore[valid-type, misc]
            _opsvorn_traced = True

            def execute(self, query: Any, vars: Any = None) -> Any:
                span = _span(self, query)
                if span is None:
                    return super().execute(query, vars)
                try:
                    return super().execute(query, vars)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

            def executemany(self, query: Any, vars_list: Any) -> Any:
                span = _span(self, query)
                if span is None:
                    return super().executemany(query, vars_list)
                try:
                    return super().executemany(query, vars_list)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

            def callproc(self, procname: Any, *args: Any) -> Any:
                span = _span(self, "CALL %s" % procname)
                if span is None:
                    return super().callproc(procname, *args)
                try:
                    return super().callproc(procname, *args)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

        TracedCursor.__name__ = TracedCursor.__qualname__ = base.__name__
        TracedCursor.__module__ = base.__module__
        _cursor_classes[base] = TracedCursor
        return TracedCursor


def _make_hook(ext: Any) -> Any:
    class TracedConnectionHook(ext.connection):  # type: ignore[valid-type, misc]
        _opsvorn_traced = True

        def cursor(self, *args: Any, **kwargs: Any) -> Any:
            # cursor(name=None, cursor_factory=None, scrollable=None, withhold=False)
            if len(args) >= 2:
                args = (args[0], _cursor_class(args[1] or self.cursor_factory or ext.cursor)) + tuple(args[2:])
            else:
                kwargs["cursor_factory"] = _cursor_class(kwargs.get("cursor_factory") or self.cursor_factory or ext.cursor)
            return super().cursor(*args, **kwargs)

    TracedConnectionHook.__name__ = TracedConnectionHook.__qualname__ = "connection"
    TracedConnectionHook.__module__ = ext.connection.__module__
    return TracedConnectionHook


def _connection_class(base: Any) -> Any:
    if base is None or base is _ext.connection:
        return _hook
    if not isinstance(base, type) or issubclass(base, _hook) or not issubclass(base, _ext.connection):
        return base
    with _lock:
        cls = _connection_classes.get(base)
        if cls is None:
            try:
                cls = type(base.__name__, (base, _hook), {"__module__": base.__module__})
            except TypeError:
                cls = base
            _connection_classes[base] = cls
        return cls


def _make_connect(orig: Callable[..., Any]) -> Callable[..., Any]:
    def connect(*args: Any, **kwargs: Any) -> Any:
        if len(args) <= 1:  # connect(dsn=None, connection_factory=None, cursor_factory=None, **kwargs)
            try:
                kwargs["connection_factory"] = _connection_class(kwargs.get("connection_factory"))
            except Exception:
                pass
        return orig(*args, **kwargs)

    return connect


def patch(module: Any) -> None:
    global _ext, _hook
    import psycopg2.extensions as ext

    _ext = ext
    _hook = _make_hook(ext)
    wrap(module, "connect", _make_connect)
