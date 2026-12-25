"""sqlite3: ``connect()`` returns a traced ``Connection`` subclass (the C types cannot be patched).

On CPython 3.11+ ``Connection.execute``/``executemany``/``executescript`` create their cursor in C
(bypassing ``cursor()``), so they are traced on the connection; on older versions they call
``cursor()`` and the cursor's method, which is traced. Cursors from ``cursor()`` are always traced.
"""

from __future__ import annotations

import threading
from typing import Any, Callable, Dict, Optional

from . import db
from ._patch import wrap

_lock = threading.Lock()
_connection_classes: Dict[type, type] = {}
_cursor_classes: Dict[type, type] = {}
_module: Any = None


def _span(name: Optional[str], sql: Any) -> Any:
    if not db.should_trace():
        return None
    return db.start("sqlite", db.statement_text(sql), name, component="sqlite3")


def _cursor_class(base: Any) -> Any:
    if not isinstance(base, type) or getattr(base, "_opsvorn_traced", False) or not issubclass(base, _module.Cursor):
        return base
    with _lock:
        cls = _cursor_classes.get(base)
        if cls is not None:
            return cls

        class TracedCursor(base):  # type: ignore[valid-type, misc]
            _opsvorn_traced = True

            def execute(self, sql: Any, *args: Any, **kwargs: Any) -> Any:
                span = _span(getattr(self.connection, "_opsvorn_db", None), sql)
                if span is None:
                    return super().execute(sql, *args, **kwargs)
                try:
                    return super().execute(sql, *args, **kwargs)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

            def executemany(self, sql: Any, *args: Any, **kwargs: Any) -> Any:
                span = _span(getattr(self.connection, "_opsvorn_db", None), sql)
                if span is None:
                    return super().executemany(sql, *args, **kwargs)
                try:
                    return super().executemany(sql, *args, **kwargs)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

            def executescript(self, script: Any, *args: Any, **kwargs: Any) -> Any:
                span = _span(getattr(self.connection, "_opsvorn_db", None), script)
                if span is None:
                    return super().executescript(script, *args, **kwargs)
                try:
                    return super().executescript(script, *args, **kwargs)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

        TracedCursor.__name__ = TracedCursor.__qualname__ = base.__name__
        TracedCursor.__module__ = base.__module__
        _cursor_classes[base] = TracedCursor
        return TracedCursor


def _connection_class(base: Any) -> Any:
    if not isinstance(base, type) or getattr(base, "_opsvorn_traced", False) or not issubclass(base, _module.Connection):
        return base
    with _lock:
        cls = _connection_classes.get(base)
        if cls is not None:
            return cls

        class TracedConnection(base):  # type: ignore[valid-type, misc]
            _opsvorn_traced = True

            def __init__(self, database: Any, *args: Any, **kwargs: Any) -> None:
                super().__init__(database, *args, **kwargs)
                self._opsvorn_db = db.file_db_name(database)

            def cursor(self, *args: Any, **kwargs: Any) -> Any:
                if args:
                    args = (_cursor_class(args[0] or _module.Cursor),) + tuple(args[1:])
                else:
                    kwargs["factory"] = _cursor_class(kwargs.get("factory") or _module.Cursor)
                return super().cursor(*args, **kwargs)

            def execute(self, sql: Any, *args: Any, **kwargs: Any) -> Any:
                span = _span(self._opsvorn_db, sql)
                if span is None:
                    return super().execute(sql, *args, **kwargs)
                try:
                    return super().execute(sql, *args, **kwargs)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

            def executemany(self, sql: Any, *args: Any, **kwargs: Any) -> Any:
                span = _span(self._opsvorn_db, sql)
                if span is None:
                    return super().executemany(sql, *args, **kwargs)
                try:
                    return super().executemany(sql, *args, **kwargs)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

            def executescript(self, script: Any, *args: Any, **kwargs: Any) -> Any:
                span = _span(self._opsvorn_db, script)
                if span is None:
                    return super().executescript(script, *args, **kwargs)
                try:
                    return super().executescript(script, *args, **kwargs)
                except BaseException as exc:
                    db.fail(span, exc)
                    raise
                finally:
                    span.end()

        TracedConnection.__name__ = TracedConnection.__qualname__ = base.__name__
        TracedConnection.__module__ = base.__module__
        for name in _delegating:  # already traced by the cursor these methods create and call
            delattr(TracedConnection, name)
        _connection_classes[base] = TracedConnection
        return TracedConnection


_delegating: tuple = ()


def _probe_delegation(module: Any, connect: Callable[..., Any]) -> tuple:
    """The ``Connection`` shortcut methods that call ``self.cursor()`` and then the cursor's own
    method (CPython < 3.11); tracing those at both levels would record every statement twice."""
    calls: list = []

    class Probe(module.Connection):  # type: ignore[misc]
        def cursor(self, *args: Any, **kwargs: Any) -> Any:
            calls.append(1)
            return super().cursor(*args, **kwargs)

    out = []
    try:
        conn = connect(":memory:", factory=Probe)
        try:
            conn.execute("create table opsvorn_probe (x)")
            for name, call in (
                ("execute", lambda: conn.execute("select 1")),
                ("executemany", lambda: conn.executemany("insert into opsvorn_probe values (?)", [(1,)])),
                ("executescript", lambda: conn.executescript("select 1;")),
            ):
                del calls[:]
                call()
                if calls:
                    out.append(name)
        finally:
            conn.close()
    except Exception:
        return ()
    return tuple(out)


# connect(database, timeout, detect_types, isolation_level, check_same_thread, factory, ...)
_FACTORY_POSITION = 4


def _make_connect(orig: Callable[..., Any]) -> Callable[..., Any]:
    def connect(database: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            if len(args) > _FACTORY_POSITION:
                args = args[:_FACTORY_POSITION] + (_connection_class(args[_FACTORY_POSITION]),) + args[_FACTORY_POSITION + 1:]
            else:
                kwargs["factory"] = _connection_class(kwargs.get("factory") or _module.Connection)
        except Exception:
            pass
        return orig(database, *args, **kwargs)

    return connect


def patch(module: Any) -> None:
    global _module, _delegating
    _module = module
    original = module.connect
    _delegating = _probe_delegation(module, original)
    wrap(module, "connect", _make_connect)
    dbapi2 = getattr(module, "dbapi2", None)
    if dbapi2 is not None and getattr(dbapi2, "connect", None) is original:
        wrap(dbapi2, "connect", _make_connect)
