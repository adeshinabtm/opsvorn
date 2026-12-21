"""Database client spans shared by the datastore integrations."""

from __future__ import annotations

import os
from typing import Any, Callable, Dict, Optional

from .. import context, trace
from ..trace import Span, SpanKind

MAX_STATEMENT = 32768

_OPERATIONS = frozenset(
    "SELECT INSERT UPDATE DELETE UPSERT MERGE REPLACE WITH CREATE ALTER DROP TRUNCATE GRANT REVOKE BEGIN START COMMIT "
    "ROLLBACK SAVEPOINT RELEASE SET SHOW EXPLAIN ANALYZE VACUUM PRAGMA COPY CALL EXEC EXECUTE DECLARE FETCH CLOSE MOVE "
    "LISTEN NOTIFY UNLISTEN LOCK PREPARE DEALLOCATE DO REINDEX REFRESH CLUSTER COMMENT ATTACH DETACH VALUES TABLE".split()
)


def sql_operation(statement: str) -> Optional[str]:
    """The leading SQL keyword (``SELECT``), skipping comments and parentheses."""
    i, n = 0, len(statement)
    while i < n:
        ch = statement[i]
        if ch.isspace() or ch in "(;":
            i += 1
        elif statement.startswith("--", i):
            end = statement.find("\n", i)
            i = n if end < 0 else end + 1
        elif statement.startswith("/*", i):
            end = statement.find("*/", i + 2)
            i = n if end < 0 else end + 2
        else:
            break
    j = i
    while j < n and (statement[j].isalpha() or statement[j] == "_"):
        j += 1
    word = statement[i:j].upper()
    return word if word in _OPERATIONS else None


def statement_text(query: Any, render: Optional[Callable[[Any], Any]] = None) -> Optional[str]:
    try:
        if isinstance(query, str):
            text = query
        elif isinstance(query, (bytes, bytearray, memoryview)):
            text = bytes(query).decode("utf-8", "replace")
        elif render is not None:
            rendered = render(query)
            text = rendered.decode("utf-8", "replace") if isinstance(rendered, (bytes, bytearray)) else str(rendered)
        else:
            text = str(query)
    except Exception:
        return None
    return text.strip()[:MAX_STATEMENT]


def should_trace() -> bool:
    return trace.is_enabled() and not context.is_suppressed()


def start(
    system: str,
    statement: Optional[str],
    name: Optional[str],
    host: Optional[str] = None,
    port: Any = None,
    component: Optional[str] = None,
    operation: Optional[str] = None,
    extra: Optional[Dict[str, Any]] = None,
) -> Optional[Span]:
    """Starts a CLIENT span for one database call (``None`` when tracing is off)."""
    try:
        if not should_trace():
            return None
        op = operation or (sql_operation(statement) if statement else None)
        attrs: Dict[str, Any] = {"db.system": system, "component": component or system}
        if name:
            attrs["db.name"] = name
        if statement:
            attrs["db.statement"] = statement
        if operation:
            attrs["db.operation"] = operation
        if host:
            attrs["server.address"] = str(host)[:255]
            if isinstance(host, str) and host.startswith("/"):
                attrs["network.transport"] = "unix"
        if port:
            try:
                attrs["server.port"] = int(port)
            except (TypeError, ValueError):
                pass
        if extra:
            attrs.update(extra)
        span_name = " ".join(p for p in (op, name) if p) or system
        span = trace.start_span(span_name, SpanKind.CLIENT, attrs)
        return span if isinstance(span, Span) else None
    except Exception:
        return None


def fail(span: Span, exc: BaseException) -> None:
    if trace._should_record(exc):
        span.record_exception(exc, escaped=True)


def run(span: Optional[Span], fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    """Calls ``fn`` inside ``span`` (records an escaping exception, always ends the span)."""
    if span is None:
        return fn(*args, **kwargs)
    try:
        return fn(*args, **kwargs)
    except BaseException as exc:
        fail(span, exc)
        raise
    finally:
        span.end()


async def run_async(span: Optional[Span], fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    if span is None:
        return await fn(*args, **kwargs)
    try:
        return await fn(*args, **kwargs)
    except BaseException as exc:
        fail(span, exc)
        raise
    finally:
        span.end()


def file_db_name(database: Any) -> Optional[str]:
    """``db.name`` for file databases (sqlite): the file name, without ``file:`` URI parts."""
    try:
        text = os.fsdecode(database) if not isinstance(database, str) else database
    except Exception:
        return None
    if text.startswith("file:"):
        text = text[5:].split("?", 1)[0]
    if text in ("", ":memory:"):
        return ":memory:"
    return os.path.basename(text.rstrip("/\\")) or text
