"""``logging`` integration: log capture (OTLP log records) and trace-id injection.

Capture: records that reach handler dispatch (``Logger.callHandlers``) at or above
``OPSVORN_LOGS_LEVEL`` (default INFO) are handed to an ``OpsvornHandler`` and shipped as OTLP log
records linked to the active span. Patching dispatch instead of adding a handler to the root
logger keeps ``logging.basicConfig()`` working (it does nothing once the root has a handler) and
also sees loggers with ``propagate = False``; the app's own handlers and output are unchanged.

Injection: ``Logger.makeRecord`` is wrapped so every record gets ``trace_id`` (32 hex chars),
``span_id`` (16 hex chars; ``"0"`` outside a span), ``service``, ``env`` and ``version``, plus the
``dd.*`` names ddtrace uses, so ``%(trace_id)s`` and existing ddtrace format strings work and
JSON formatters include them. Wrapping ``makeRecord`` (like ddtrace) rather than installing a
record factory applies the fields after ``extra``: a factory would make
``logger.info(..., extra={"version": v})`` raise ``KeyError`` in the app; values passed in
``extra`` are kept.
"""

from __future__ import annotations

import logging
import threading
import time
import traceback
from typing import Any, Callable, Dict, List, Optional, Tuple

from . import _log, context, trace

STANDARD_ATTRS = frozenset(
    (
        "name", "msg", "args", "levelname", "levelno", "pathname", "filename", "module", "exc_info",
        "exc_text", "stack_info", "lineno", "funcName", "created", "msecs", "relativeCreated", "thread",
        "threadName", "processName", "process", "taskName", "message", "asctime",
    )
)
INJECTED_ATTRS = frozenset(
    ("trace_id", "span_id", "service", "env", "version", "dd.trace_id", "dd.span_id", "dd.service", "dd.env", "dd.version")
)
MAX_EXTRA = 1024
MAX_EXTRAS = 64
MAX_BODY = 64 * 1024


def severity_number(levelno: int) -> int:
    """Python level -> OTLP severity (DEBUG 5, INFO 9, WARNING 13, ERROR 17, CRITICAL 21)."""
    if levelno < logging.DEBUG:
        return 1
    if levelno < logging.INFO:
        return 5
    if levelno < logging.WARNING:
        return 9
    if levelno < logging.ERROR:
        return 13
    if levelno < logging.CRITICAL:
        return 17
    return 21


def _value(v: Any) -> Dict[str, Any]:
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int) and -(1 << 63) <= v < (1 << 63):
        return {"intValue": str(v)}
    if isinstance(v, float) and v == v and v not in (float("inf"), float("-inf")):
        return {"doubleValue": v}
    if isinstance(v, str):
        s = v
    else:
        try:
            s = str(v)
        except Exception:
            s = "<unprintable %s>" % type(v).__name__
    if len(s) > MAX_EXTRA:
        s = s[: MAX_EXTRA - 1] + "\u2026"
    return {"stringValue": s}


def _attr(key: str, v: Any) -> Dict[str, Any]:
    return {"key": key, "value": _value(v)}


def _str_attr(key: str, v: Any) -> Dict[str, Any]:
    if type(v) is str and len(v) <= MAX_EXTRA:
        return {"key": key, "value": {"stringValue": v}}
    return _attr(key, v)


def _extra_keys(d: Dict[str, Any]) -> Any:
    """The record's ``extra`` fields: everything but the standard attributes and, when injection
    is on, the correlation fields it added (an app's own ``extra={"version": ...}`` is kept)."""
    rest = d.keys() - STANDARD_ATTRS
    if rest and _orig_make_record is not None:
        fields = _fields
        for key in INJECTED_ATTRS & rest:
            base = key[3:] if key.startswith("dd.") else key
            if base in ("trace_id", "span_id") or fields.get(base) == d[key]:
                rest.discard(key)
    return rest


def to_otlp(record: logging.LogRecord, span: Any = None) -> Dict[str, Any]:
    """Converts a ``LogRecord`` to an OTLP/JSON log record."""
    try:
        message = record.getMessage()
    except Exception:
        message = str(getattr(record, "msg", ""))
    if len(message) > MAX_BODY:
        message = message[:MAX_BODY]
    created = getattr(record, "created", None) or time.time()
    attrs: List[Dict[str, Any]] = [_str_attr("logger.name", record.name)]
    if record.funcName:
        attrs.append(_str_attr("code.function", record.funcName))
    if record.pathname:
        attrs.append(_str_attr("code.file.path", record.pathname))
    if record.lineno:
        attrs.append({"key": "code.line.number", "value": {"intValue": str(int(record.lineno))}})
    if record.threadName:
        attrs.append(_str_attr("thread.name", record.threadName))
    exc = record.exc_info
    if exc and isinstance(exc, tuple) and exc[0] is not None:
        from . import errors

        try:
            attrs.append(_attr("exception.type", errors.type_name(exc[0])))
            attrs.append(_attr("exception.message", errors.message_of(exc[1]) if exc[1] is not None else ""))
            text = record.exc_text or "".join(traceback.format_exception(*exc))
            attrs.append({"key": "exception.stacktrace", "value": {"stringValue": text[:30000]}})
        except Exception:
            pass
    if record.stack_info:
        attrs.append({"key": "code.stacktrace", "value": {"stringValue": str(record.stack_info)[:30000]}})
    d = record.__dict__
    extra = _extra_keys(d)
    if extra:
        n = 0
        for key in d:  # in the record's order
            if key not in extra or key.startswith("_"):
                continue
            v = d[key]
            if v is None:
                continue
            if n >= MAX_EXTRAS:
                break
            attrs.append(_attr(key, v))
            n += 1
    out: Dict[str, Any] = {
        "timeUnixNano": str(int(created * 1e9)),
        "observedTimeUnixNano": str(time.time_ns()),
        "severityNumber": severity_number(record.levelno),
        "severityText": record.levelname,
        "body": {"stringValue": message},
        "attributes": attrs,
    }
    if span is None:
        span = context.get_current()
    if isinstance(span, trace.Span):
        out["traceId"] = span.trace_id_hex
        out["spanId"] = span.span_id_hex
        out["flags"] = 1
    else:
        ids = _recorded_by(record)
        if ids is not None:
            out["traceId"], out["spanId"] = ids
            out["flags"] = 1
    return out


def _recorded_by(record: logging.LogRecord) -> Optional[Tuple[str, str]]:
    """The span that recorded the record's exception, for a log written after that span ended."""
    exc = record.exc_info
    if not exc or not isinstance(exc, tuple) or len(exc) < 2 or exc[1] is None:
        return None
    from . import errors

    return errors.recorded_by(exc[1])


class OpsvornHandler(logging.Handler):
    """Ships records to Opsvorn. Attached automatically through dispatch; usable manually as well."""

    def __init__(self, sink: Optional[Callable[[Dict[str, Any]], None]] = None, level: int = logging.INFO) -> None:
        super().__init__(level)
        self._sink = sink

    def emit(self, record: logging.LogRecord) -> None:
        sink = self._sink
        if sink is None:
            return
        try:
            if record.name == "opsvorn_sdk" or record.name.startswith("opsvorn_sdk.") or context.is_suppressed():
                return
            sink(to_otlp(record))
        except Exception:
            pass

    def handleError(self, record: logging.LogRecord) -> None:  # never print SDK errors
        pass


_handler: Optional[OpsvornHandler] = None
_orig_call_handlers: Optional[Callable[..., Any]] = None
_orig_make_record: Optional[Callable[..., Any]] = None
_fields: Dict[str, str] = {}
_lock = threading.Lock()


def handler() -> Optional[OpsvornHandler]:
    return _handler


def install_capture(sink: Callable[[Dict[str, Any]], None], level: int) -> OpsvornHandler:
    """Captures every dispatched record at or above ``level`` (idempotent)."""
    global _handler, _orig_call_handlers
    with _lock:
        if _handler is None:
            _handler = OpsvornHandler(sink, level)
        else:
            _handler._sink = sink
            _handler.setLevel(level)
        if _orig_call_handlers is None:
            orig = logging.Logger.callHandlers
            _orig_call_handlers = orig
            h = _handler

            def callHandlers(self: logging.Logger, record: logging.LogRecord) -> None:
                if record.levelno >= h.level:
                    try:
                        h.handle(record)
                    except Exception:
                        pass
                orig(self, record)

            callHandlers.__wrapped__ = orig  # type: ignore[attr-defined]
            logging.Logger.callHandlers = callHandlers  # type: ignore[assignment]
    return _handler


def uninstall_capture() -> None:
    global _orig_call_handlers
    with _lock:
        if _orig_call_handlers is not None:
            logging.Logger.callHandlers = _orig_call_handlers  # type: ignore[assignment]
            _orig_call_handlers = None
        if _handler is not None:
            _handler._sink = None


def correlation_fields(span: Any = None) -> Dict[str, str]:
    """``{"trace_id", "span_id", "service", "env", "version"}`` for the active span, for loggers
    that are not ``logging`` (structlog processors, loguru ``patch``, print statements)."""
    if span is None:
        span = context.get_current()
    if isinstance(span, trace.Span):
        tid, sid = span.trace_id_hex, span.span_id_hex
    else:
        tid, sid = "0", "0"
    out = {"trace_id": tid, "span_id": sid}
    out.update(_fields)
    return out


def install_injection(service: str, env: Optional[str], version: Optional[str]) -> None:
    """Adds correlation fields to every new ``LogRecord`` (idempotent)."""
    global _orig_make_record, _fields
    _fields = {"service": service or "", "env": env or "", "version": version or ""}
    with _lock:
        if _orig_make_record is not None:
            return
        orig = logging.Logger.makeRecord
        _orig_make_record = orig

        def makeRecord(self: logging.Logger, *args: Any, **kwargs: Any) -> logging.LogRecord:
            record = orig(self, *args, **kwargs)
            try:
                inject(record)
            except Exception:
                pass
            return record

        makeRecord.__wrapped__ = orig  # type: ignore[attr-defined]
        logging.Logger.makeRecord = makeRecord  # type: ignore[assignment]


def inject(record: logging.LogRecord) -> None:
    d = record.__dict__
    span = context.get_current()
    if isinstance(span, trace.Span):
        tid, sid, dd_sid = span.trace_id_hex, span.span_id_hex, str(span.span_id)
    else:
        ids = _recorded_by(record)
        tid, sid, dd_sid = (ids[0], ids[1], str(int(ids[1], 16))) if ids is not None else ("0", "0", "0")
    f = _fields
    for key, value in (
        ("trace_id", tid), ("span_id", sid), ("service", f.get("service", "")), ("env", f.get("env", "")),
        ("version", f.get("version", "")), ("dd.trace_id", tid), ("dd.span_id", dd_sid),
        ("dd.service", f.get("service", "")), ("dd.env", f.get("env", "")), ("dd.version", f.get("version", "")),
    ):
        if key not in d:
            d[key] = value


def uninstall_injection() -> None:
    global _orig_make_record
    with _lock:
        if _orig_make_record is not None:
            logging.Logger.makeRecord = _orig_make_record  # type: ignore[assignment]
            _orig_make_record = None


def install(config: Any, sink: Callable[[Dict[str, Any]], None]) -> None:
    if config.logs_injection:
        install_injection(config.service, config.env, config.version)
    if config.logs_capture:
        install_capture(sink, config.logs_level)
    _log.debug("logs: capture=%s (level %s) injection=%s", config.logs_capture, logging.getLevelName(config.logs_level), config.logs_injection)
