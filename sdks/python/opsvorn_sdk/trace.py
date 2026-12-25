"""Spans, trace groups, sampling decisions and the tracer API.

Spans of one local trace segment (a "trace group": the local root span plus every descendant
started in this process) are buffered until the local root ends. The group is then kept or dropped
as a whole: groups with an error are always kept (``opsvorn.sample_rate = 1``), other groups are kept
when the consistent sampler says so (``opsvorn.sample_rate = p``). Spans that end after the root
(background work) follow the group's decision.
"""

from __future__ import annotations

import functools
import sys
import threading
import time
import weakref
from typing import Any, Callable, Dict, Iterator, List, Mapping, Optional, Sequence, Tuple, TypeVar, Union

from . import _log, context, ids
from .sampling import Sampler, is_sampled, rate_from_tracestate, rv_from_tracestate

F = TypeVar("F", bound=Callable[..., Any])

MAX_ATTRIBUTES = 128
MAX_EVENTS = 128
MAX_LINKS = 32
MAX_BUFFERED_SPANS = 512
MAX_STRING = 65536


class SpanKind:
    INTERNAL = 1
    SERVER = 2
    CLIENT = 3
    PRODUCER = 4
    CONSUMER = 5


_KIND_NAMES = {"internal": 1, "server": 2, "client": 3, "producer": 4, "consumer": 5}


class StatusCode:
    UNSET = 0
    OK = 1
    ERROR = 2


_STATUS_NAMES = {"unset": 0, "ok": 1, "error": 2}


def _kind(value: Any) -> int:
    if isinstance(value, int) and 1 <= value <= 5:
        return value
    if isinstance(value, str):
        return _KIND_NAMES.get(value.lower(), 1)
    name = getattr(value, "name", None)  # OpenTelemetry SpanKind enum (INTERNAL = 0 there)
    if isinstance(name, str):
        return _KIND_NAMES.get(name.lower(), 1)
    return 1


def _status(value: Any) -> int:
    if isinstance(value, bool):
        return StatusCode.ERROR if value else StatusCode.OK
    if isinstance(value, int) and 0 <= value <= 2:
        return value
    if isinstance(value, str):
        return _STATUS_NAMES.get(value.lower(), 0)
    code = getattr(value, "status_code", None)  # OpenTelemetry Status object
    if code is not None:
        return _status(getattr(code, "name", code))
    name = getattr(value, "name", None)
    if isinstance(name, str):
        return _STATUS_NAMES.get(name.lower(), 0)
    return 0


def clean_value(value: Any) -> Any:
    """Coerces an attribute value to an OTLP-compatible type."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value if len(value) <= MAX_STRING else value[:MAX_STRING]
    if isinstance(value, bytes):
        try:
            return value.decode("utf-8", "replace")[:MAX_STRING]
        except Exception:
            return repr(value)[:MAX_STRING]
    if isinstance(value, (list, tuple)):
        return [clean_value(v) for v in list(value)[:128]]
    try:
        return str(value)[:MAX_STRING]
    except Exception:
        return "<unprintable %s>" % type(value).__name__


# ------------------------------------------------------------------------------------- module state

_sink: Optional[Callable[["Span"], None]] = None
_sampler: Optional[Sampler] = None
_enabled = False
_generation = 0
_open_groups: "weakref.WeakSet[TraceGroup]" = weakref.WeakSet()
_open_lock = threading.Lock()


def configure(sampler: Sampler, sink: Callable[["Span"], None]) -> None:
    global _sampler, _sink, _enabled
    _sampler = sampler
    _sink = sink
    _enabled = True


def disable() -> None:
    global _enabled
    _enabled = False


def is_enabled() -> bool:
    return _enabled


def after_fork_in_child() -> None:
    """Spans inherited from the parent process belong to the parent; new spans start new groups."""
    global _generation, _open_groups, _open_lock
    _generation += 1
    _open_groups = weakref.WeakSet()
    _open_lock = threading.Lock()


# -------------------------------------------------------------------------------------- span context


class SpanContext:
    """Identifies a span; ``is_remote`` contexts come from incoming headers."""

    __slots__ = ("trace_id", "span_id", "sampled", "trace_state", "is_remote", "rate", "origin")

    def __init__(
        self,
        trace_id: int,
        span_id: int,
        sampled: Optional[bool] = None,
        trace_state: Optional[str] = None,
        is_remote: bool = True,
        rate: Optional[float] = None,
        origin: Optional[str] = None,
    ) -> None:
        self.trace_id = trace_id
        self.span_id = span_id
        self.sampled = sampled
        self.trace_state = trace_state
        self.is_remote = is_remote
        self.rate = rate
        self.origin = origin

    @property
    def is_valid(self) -> bool:
        return bool(self.trace_id) and bool(self.span_id)

    @property
    def trace_id_hex(self) -> str:
        return ids.trace_id_hex(self.trace_id)

    @property
    def span_id_hex(self) -> str:
        return ids.span_id_hex(self.span_id)

    @property
    def trace_flags(self) -> int:
        return 1 if self.sampled else 0

    def __repr__(self) -> str:
        return "SpanContext(trace_id=%s, span_id=%s, sampled=%s, remote=%s)" % (self.trace_id_hex, self.span_id_hex, self.sampled, self.is_remote)


INVALID_CONTEXT = SpanContext(0, 0, False, None, False)


# -------------------------------------------------------------------------------------- trace group


class TraceGroup:
    """The local segment of a trace: buffered until its root ends, then kept or dropped as a whole."""

    __slots__ = (
        "trace_id", "root", "lock", "buffer", "decision", "rate", "rate_known", "has_error", "finalized",
        "export_rate", "generation", "trace_state", "rv", "origin", "dropped", "__weakref__",
    )

    def __init__(self, trace_id: int, parent: Optional[SpanContext]) -> None:
        self.trace_id = trace_id
        self.root: Optional[Span] = None
        self.lock = threading.Lock()
        self.buffer: List[Span] = []
        self.decision: Optional[bool] = None
        self.rate: Optional[float] = None
        # False when a sampled parent did not say at which rate: the threshold is then not propagated
        self.rate_known = True
        self.has_error = False
        self.finalized = False
        self.export_rate: Optional[float] = None
        self.generation = _generation
        self.trace_state: Optional[str] = None
        self.rv: Optional[int] = None
        self.origin: Optional[str] = None
        self.dropped = 0
        if parent is not None:
            self.trace_state = parent.trace_state
            self.origin = parent.origin
            self.rv = rv_from_tracestate(parent.trace_state)
            if parent.sampled is not None:
                self.decision = parent.sampled
                rate = parent.rate if parent.rate is not None else rate_from_tracestate(parent.trace_state)
                self.rate = rate if rate is not None and rate > 0 else 1.0
                self.rate_known = rate is not None and rate > 0

    def _decide_locked(self) -> bool:
        if self.decision is None:
            root = self.root
            try:
                rate = _sampler.root_rate(root.name, root.attributes) if (_sampler is not None and root is not None) else 1.0
            except Exception:
                rate = 1.0
            self.rate = rate
            self.decision = is_sampled(self.trace_id, rate, self.rv)
            _log.debug("trace %s sampling decision: %s (rate %s)", ids.trace_id_hex(self.trace_id), self.decision, rate)
        return self.decision

    def decide(self) -> bool:
        if self.decision is not None:
            return self.decision
        with self.lock:
            return self._decide_locked()

    def _flush_rate_locked(self) -> Optional[float]:
        if self.has_error:
            return 1.0
        if self._decide_locked():
            return self.rate if self.rate is not None else 1.0
        return None

    def on_end(self, span: "Span") -> None:
        if self.generation != _generation:
            return  # inherited from the parent process: the parent exports it
        out: Optional[List[Span]] = None
        rate: Optional[float] = None
        with self.lock:
            if span.status_code == StatusCode.ERROR:
                self.has_error = True
            if self.finalized:
                rate = self.export_rate
                if rate is None and span.status_code == StatusCode.ERROR:
                    rate = 1.0
                if rate is not None:
                    out = [span]
            else:
                self.buffer.append(span)
                if span is self.root:
                    self.finalized = True
                    rate = self._flush_rate_locked()
                    self.export_rate = rate
                    if rate is not None:
                        out = self.buffer
                    self.buffer = []
                elif len(self.buffer) >= MAX_BUFFERED_SPANS:
                    rate = self._flush_rate_locked()
                    if rate is not None:
                        out = self.buffer
                        self.buffer = []
                    else:
                        for i, s in enumerate(self.buffer):
                            if s.status_code != StatusCode.ERROR:
                                del self.buffer[i]
                                break
                        self.dropped += 1
                        _count_dropped()
        if span is self.root:
            try:
                _open_groups.discard(self)
            except Exception:
                pass
            if self.dropped:
                _log.debug("trace %s: %d spans dropped (per-trace buffer full)", ids.trace_id_hex(self.trace_id), self.dropped)
        if out and _sink is not None:
            for s in out:
                s._rate = rate
                try:
                    _sink(s)
                except Exception:
                    _log.exception("span sink failed")

    def drain(self, timeout: float = 0.05) -> None:
        """Exports finished spans of a still-open group that is kept (at shutdown)."""
        if self.generation != _generation or not self.lock.acquire(timeout=timeout):
            return
        try:
            if self.finalized or not self.buffer:
                return
            rate = self._flush_rate_locked()
            out = self.buffer if rate is not None else []
            self.buffer = []
        finally:
            self.lock.release()
        if _sink is not None:
            for s in out:
                s._rate = rate
                _sink(s)


_dropped_total = 0


def _count_dropped() -> None:
    global _dropped_total
    _dropped_total += 1


def take_dropped() -> int:
    """Spans dropped by full per-trace buffers since the last call (for self-metrics)."""
    global _dropped_total
    n, _dropped_total = _dropped_total, 0
    return n


def drain_open_groups() -> None:
    for group in list(_open_groups):
        try:
            group.drain()
        except Exception:
            _log.exception("draining open trace failed")


# --------------------------------------------------------------------------------------------- spans


class Span:
    """A recording span. Use it as a context manager to end it (it is not made current)."""

    __slots__ = (
        "name", "trace_id", "span_id", "parent_span_id", "kind", "start_time", "end_time", "attributes",
        "events", "links", "status_code", "status_message", "scope", "_group", "_rate", "_perf",
        "_dropped", "_recorded", "__weakref__",
    )

    def __init__(
        self,
        name: str,
        group: TraceGroup,
        parent_span_id: Optional[int],
        kind: int,
        attributes: Optional[Mapping[str, Any]],
        links: Optional[Sequence[Any]],
        start_time: Optional[int],
        scope: Optional[Tuple[str, str]],
    ) -> None:
        self.name = str(name)
        self.trace_id = group.trace_id
        self.span_id = ids.new_span_id()
        self.parent_span_id = parent_span_id
        self.kind = kind
        self._perf = time.perf_counter_ns() if start_time is None else None
        self.start_time = time.time_ns() if start_time is None else int(start_time)
        self.end_time: Optional[int] = None
        self.attributes: Dict[str, Any] = {}
        self.events: List[Tuple[str, int, Dict[str, Any]]] = []
        self.links: List[Tuple[int, int, Optional[str], Dict[str, Any]]] = []
        self.status_code = StatusCode.UNSET
        self.status_message: Optional[str] = None
        self.scope = scope
        self._group = group
        self._rate: Optional[float] = None
        self._dropped = 0
        self._recorded: Optional[List[int]] = None
        if attributes:
            self.set_attributes(attributes)
        if links:
            for link in links:
                if isinstance(link, tuple) and len(link) == 2:
                    self.add_link(link[0], link[1])
                else:
                    self.add_link(getattr(link, "context", link), getattr(link, "attributes", None))

    # -- identity

    @property
    def context(self) -> SpanContext:
        g = self._group
        return SpanContext(self.trace_id, self.span_id, g.decision if g.decision is not None else True, g.trace_state, False, g.rate, g.origin)

    def get_span_context(self) -> SpanContext:
        return self.context

    @property
    def trace_id_hex(self) -> str:
        return ids.trace_id_hex(self.trace_id)

    @property
    def span_id_hex(self) -> str:
        return ids.span_id_hex(self.span_id)

    @property
    def local_root(self) -> "Span":
        root = self._group.root
        return root if root is not None else self

    def is_recording(self) -> bool:
        return self.end_time is None

    @property
    def ended(self) -> bool:
        return self.end_time is not None

    # -- data

    def set_attribute(self, key: str, value: Any) -> "Span":
        try:
            if value is None:
                self.attributes.pop(key, None)
                return self
            if key not in self.attributes and len(self.attributes) >= MAX_ATTRIBUTES:
                self._dropped += 1
                return self
            self.attributes[str(key)] = clean_value(value)
        except Exception:
            pass
        return self

    def set_attributes(self, attributes: Mapping[str, Any]) -> "Span":
        try:
            for k, v in attributes.items():
                self.set_attribute(k, v)
        except Exception:
            pass
        return self

    # Datadog-style aliases.
    set_tag = set_attribute

    def set_tags(self, tags: Mapping[str, Any]) -> "Span":
        return self.set_attributes(tags)

    def add_event(self, name: str, attributes: Optional[Mapping[str, Any]] = None, timestamp: Optional[int] = None) -> "Span":
        try:
            if len(self.events) >= MAX_EVENTS:
                self._dropped += 1
                return self
            attrs = {str(k): clean_value(v) for k, v in (attributes or {}).items() if v is not None}
            self.events.append((str(name), int(timestamp) if timestamp else time.time_ns(), attrs))
        except Exception:
            pass
        return self

    def add_link(self, ctx: Any, attributes: Optional[Mapping[str, Any]] = None) -> "Span":
        try:
            if isinstance(ctx, Span):
                ctx = ctx.context
            trace_id = getattr(ctx, "trace_id", 0)
            span_id = getattr(ctx, "span_id", 0)
            if not trace_id or not span_id or len(self.links) >= MAX_LINKS:
                return self
            attrs = {str(k): clean_value(v) for k, v in (attributes or {}).items() if v is not None}
            ts = getattr(ctx, "trace_state", None)
            self.links.append((int(trace_id), int(span_id), ts if isinstance(ts, str) else None, attrs))
        except Exception:
            pass
        return self

    def set_status(self, status: Any, description: Optional[str] = None) -> "Span":
        """Sets the status (``"ok"``, ``"error"``, ``StatusCode.*``); ``unset`` is ignored and OK is final."""
        try:
            code = _status(status)
            if description is None:
                description = getattr(status, "description", None)
            if code == StatusCode.UNSET or self.status_code == StatusCode.OK:
                return self
            self.status_code = code
            if code == StatusCode.ERROR and description:
                self.status_message = str(description)[:1024]
            elif code == StatusCode.OK:
                self.status_message = None
        except Exception:
            pass
        return self

    def _reset_status(self) -> None:
        self.status_code = StatusCode.UNSET
        self.status_message = None

    def record_exception(
        self,
        exception: BaseException,
        attributes: Optional[Mapping[str, Any]] = None,
        timestamp: Optional[int] = None,
        escaped: bool = False,
        set_status: bool = True,
    ) -> "Span":
        """Adds an ``exception`` event (type, message, stack trace, frames with locals) and sets ERROR."""
        try:
            if exception is None:
                return self
            key = id(exception)
            if self._recorded is not None and key in self._recorded:
                if set_status:
                    self.set_status(StatusCode.ERROR)
                return self
            from . import errors

            attrs = errors.exception_attributes(exception)
            if attributes:
                attrs.update(attributes)
            if escaped:
                attrs["exception.escaped"] = True
            self.add_event("exception", attrs, timestamp)
            if self._recorded is None:
                self._recorded = []
            self._recorded.append(key)
            errors.mark_recorded(exception)
            errors.remember_span(exception, self.trace_id_hex, self.span_id_hex)
            if set_status:
                self.status_code = StatusCode.ERROR
                self.status_message = str(attrs.get("exception.message") or attrs.get("exception.type") or "error")[:1024]
        except Exception:
            _log.exception("record_exception failed")
        return self

    def has_recorded(self, exception: BaseException) -> bool:
        return self._recorded is not None and id(exception) in self._recorded

    def update_name(self, name: str) -> "Span":
        self.name = str(name)
        return self

    def end(self, end_time: Optional[int] = None) -> None:
        if self.end_time is not None:
            return
        try:
            if end_time is not None:
                self.end_time = int(end_time)
            elif self._perf is not None:
                self.end_time = self.start_time + max(0, time.perf_counter_ns() - self._perf)
            else:
                self.end_time = max(self.start_time, time.time_ns())
            self._group.on_end(self)
        except Exception:
            _log.exception("span end failed")

    finish = end

    def __enter__(self) -> "Span":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        if exc is not None and _should_record(exc):
            self.record_exception(exc, escaped=True)
        self.end()

    def __repr__(self) -> str:
        return "<Span %r trace_id=%s span_id=%s>" % (self.name, self.trace_id_hex, self.span_id_hex)


class NoopSpan:
    """Returned when the SDK is disabled or not initialized; every method is a no-op."""

    __slots__ = ()
    name = ""
    trace_id = 0
    span_id = 0
    parent_span_id = None
    attributes: Dict[str, Any] = {}
    status_code = StatusCode.UNSET
    trace_id_hex = "0" * 32
    span_id_hex = "0" * 16

    @property
    def context(self) -> SpanContext:
        return INVALID_CONTEXT

    def get_span_context(self) -> SpanContext:
        return INVALID_CONTEXT

    @property
    def local_root(self) -> "NoopSpan":
        return self

    def is_recording(self) -> bool:
        return False

    @property
    def ended(self) -> bool:
        return True

    def _noop(self, *args: Any, **kwargs: Any) -> "NoopSpan":
        return self

    set_attribute = set_attributes = set_tag = set_tags = add_event = add_link = set_status = _noop
    record_exception = update_name = _noop

    def has_recorded(self, exception: BaseException) -> bool:
        return False

    def end(self, end_time: Optional[int] = None) -> None:
        return None

    finish = end

    def __enter__(self) -> "NoopSpan":
        return self

    def __exit__(self, *args: Any) -> None:
        return None

    def __bool__(self) -> bool:
        return False


NOOP_SPAN = NoopSpan()
AnySpan = Union[Span, NoopSpan]


def _should_record(exc: BaseException) -> bool:
    if isinstance(exc, (GeneratorExit, KeyboardInterrupt)):
        return False
    if isinstance(exc, SystemExit):
        return exc.code not in (None, 0)
    aio = sys.modules.get("asyncio")  # not imported eagerly: no task can be cancelled without it
    return not (aio is not None and isinstance(exc, aio.CancelledError))


_CURRENT: Any = object()


def start_span(
    name: str,
    kind: Any = SpanKind.INTERNAL,
    attributes: Optional[Mapping[str, Any]] = None,
    links: Optional[Sequence[Any]] = None,
    start_time: Optional[int] = None,
    parent: Any = _CURRENT,
    scope: Optional[Tuple[str, str]] = None,
) -> AnySpan:
    if not _enabled:
        return NOOP_SPAN
    try:
        if context.is_suppressed():
            return NOOP_SPAN
        if parent is _CURRENT:
            parent = context.get_current()
        parent_span: Optional[Span] = None
        remote: Optional[SpanContext] = None
        if isinstance(parent, Span):
            if parent._group.generation == _generation:
                parent_span = parent
            else:
                g = parent._group
                remote = SpanContext(parent.trace_id, parent.span_id, g.decision, g.trace_state, True, g.rate, g.origin)
        elif isinstance(parent, SpanContext):
            if parent.is_valid:
                remote = parent
        if parent_span is not None:
            return Span(name, parent_span._group, parent_span.span_id, _kind(kind), attributes, links, start_time, scope)
        group = TraceGroup(remote.trace_id if remote is not None else ids.new_trace_id(), remote)
        span = Span(name, group, remote.span_id if remote is not None else None, _kind(kind), attributes, links, start_time, scope)
        group.root = span
        try:
            _open_groups.add(group)
        except Exception:
            pass
        return span
    except Exception:
        _log.exception("start_span failed")
        return NOOP_SPAN


def current_span() -> AnySpan:
    """The active span, or a no-op span when there is none."""
    span = context.get_current()
    return span if isinstance(span, Span) else NOOP_SPAN


def entry_span() -> AnySpan:
    """The local root (service entry) span of the active trace."""
    span = context.get_current()
    return span.local_root if isinstance(span, Span) else NOOP_SPAN


def _is_coroutine_function(fn: Any) -> bool:
    import inspect  # deferred: only decorators need it

    return inspect.iscoroutinefunction(fn)


class _ActiveSpan:
    """Context manager and decorator returned by ``start_as_current_span``."""

    __slots__ = ("_name", "_kwargs", "_record", "_set_status", "_end", "_span", "_token")

    def __init__(self, name: Optional[str], kwargs: Dict[str, Any], record_exception: bool, set_status_on_exception: bool, end_on_exit: bool) -> None:
        self._name = name
        self._kwargs = kwargs
        self._record = record_exception
        self._set_status = set_status_on_exception
        self._end = end_on_exit
        self._span: AnySpan = NOOP_SPAN
        self._token: Any = None

    def __enter__(self) -> AnySpan:
        self._span = start_span(self._name or "span", **self._kwargs)
        self._token = context.set_current(self._span) if isinstance(self._span, Span) else None
        return self._span

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        span = self._span
        try:
            if exc is not None and isinstance(span, Span) and _should_record(exc):
                if self._record:
                    span.record_exception(exc, escaped=True, set_status=self._set_status)
                elif self._set_status:
                    span.set_status(StatusCode.ERROR, "%s: %s" % (type(exc).__name__, exc))
        finally:
            if self._token is not None:
                context.reset_current(self._token)
                self._token = None
            if self._end:
                span.end()

    async def __aenter__(self) -> AnySpan:
        return self.__enter__()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.__exit__(exc_type, exc, tb)

    def _fresh(self, name: str) -> "_ActiveSpan":
        return _ActiveSpan(name, self._kwargs, self._record, self._set_status, self._end)

    def __call__(self, fn: F) -> F:
        name = self._name or getattr(fn, "__qualname__", None) or getattr(fn, "__name__", "function")
        if _is_coroutine_function(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                with self._fresh(name):
                    return await fn(*args, **kwargs)

            return async_wrapper  # type: ignore[return-value]

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            with self._fresh(name):
                return fn(*args, **kwargs)

        return wrapper  # type: ignore[return-value]


class _UseSpan:
    __slots__ = ("_span", "_end", "_record", "_token")

    def __init__(self, span: AnySpan, end_on_exit: bool, record_exception: bool) -> None:
        self._span = span
        self._end = end_on_exit
        self._record = record_exception
        self._token: Any = None

    def __enter__(self) -> AnySpan:
        self._token = context.set_current(self._span) if isinstance(self._span, Span) else None
        return self._span

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        try:
            if exc is not None and self._record and isinstance(self._span, Span) and _should_record(exc):
                self._span.record_exception(exc, escaped=True)
        finally:
            if self._token is not None:
                context.reset_current(self._token)
            if self._end:
                self._span.end()


class Tracer:
    """``opsvorn_sdk.tracer``: creates spans. Safe to use before ``init()`` (spans are no-ops)."""

    def start_span(
        self,
        name: str,
        kind: Any = SpanKind.INTERNAL,
        attributes: Optional[Mapping[str, Any]] = None,
        links: Optional[Sequence[Any]] = None,
        start_time: Optional[int] = None,
        parent: Any = _CURRENT,
        context: Any = None,
    ) -> AnySpan:
        """Starts a span (child of the active span unless ``parent`` is given); call ``end()``."""
        if context is not None and parent is _CURRENT:
            parent = context
        return start_span(name, kind, attributes, links, start_time, parent)

    def start_as_current_span(
        self,
        name: Optional[str] = None,
        kind: Any = SpanKind.INTERNAL,
        attributes: Optional[Mapping[str, Any]] = None,
        links: Optional[Sequence[Any]] = None,
        start_time: Optional[int] = None,
        parent: Any = _CURRENT,
        record_exception: bool = True,
        set_status_on_exception: bool = True,
        end_on_exit: bool = True,
    ) -> _ActiveSpan:
        """``with tracer.start_as_current_span("work") as span:`` or ``@tracer.start_as_current_span()``."""
        kwargs = {"kind": kind, "attributes": attributes, "links": links, "start_time": start_time, "parent": parent}
        return _ActiveSpan(name, kwargs, record_exception, set_status_on_exception, end_on_exit)

    def wrap(self, name: Optional[str] = None, **kwargs: Any) -> Callable[[F], F]:
        """Decorator like ddtrace's ``tracer.wrap()``: one span per call, named after the function."""
        span_kwargs = {k: kwargs[k] for k in ("kind", "attributes") if k in kwargs}
        resource = kwargs.get("resource")
        if resource:
            span_kwargs["attributes"] = dict(span_kwargs.get("attributes") or {}, **{"resource.name": resource})

        def decorate(fn: F) -> F:
            return self.start_as_current_span(name, **span_kwargs)(fn)

        return decorate

    def use_span(self, span: AnySpan, end_on_exit: bool = False, record_exception: bool = True) -> _UseSpan:
        """Makes an existing span current for the ``with`` block."""
        return _UseSpan(span, end_on_exit, record_exception)

    def current_span(self) -> AnySpan:
        return current_span()

    def entry_span(self) -> AnySpan:
        return entry_span()

    def trace(self, name: str, **kwargs: Any) -> _ActiveSpan:
        """ddtrace-style alias for ``start_as_current_span``."""
        attrs = dict(kwargs.get("attributes") or {})
        if kwargs.get("resource"):
            attrs["resource.name"] = kwargs["resource"]
        if kwargs.get("span_type"):
            attrs["span.type"] = kwargs["span_type"]
        return self.start_as_current_span(name, kind=kwargs.get("kind", SpanKind.INTERNAL), attributes=attrs or None)


tracer = Tracer()


def iter_open_groups() -> Iterator[TraceGroup]:
    return iter(list(_open_groups))
