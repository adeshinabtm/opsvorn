"""Trace context propagation: W3C trace context, Datadog headers (incl. ``_dd.p.tid``) and B3."""

from __future__ import annotations

from typing import Any, Callable, Dict, Iterable, List, Mapping, MutableMapping, Optional, Sequence, Tuple

from . import trace
from .sampling import with_threshold

Getter = Callable[[str], Optional[str]]
Setter = Callable[[str, str], None]

_LOW64 = (1 << 64) - 1
_styles: List[str] = ["tracecontext", "datadog"]
_extract_order: List[str] = ["tracecontext", "datadog", "b3", "b3multi"]

# Header names every propagator may write (lower case).
ALL_HEADERS = (
    "traceparent", "tracestate", "x-datadog-trace-id", "x-datadog-parent-id", "x-datadog-sampling-priority",
    "x-datadog-origin", "x-datadog-tags", "b3", "x-b3-traceid", "x-b3-spanid", "x-b3-sampled", "x-b3-flags",
    "x-b3-parentspanid",
)


def configure(styles: Sequence[str]) -> None:
    """Sets the inject styles; extraction tries the configured styles first, then the others."""
    global _styles, _extract_order
    _styles = [s for s in styles if s in ("tracecontext", "datadog", "b3", "b3multi")]
    _extract_order = list(_styles) + [s for s in ("tracecontext", "datadog", "b3", "b3multi") if s not in _styles]


def inject_styles() -> List[str]:
    return list(_styles)


def _hex(s: str, length: int) -> Optional[int]:
    if len(s) != length:
        return None
    try:
        return int(s, 16)
    except ValueError:
        return None


def _dec(s: Optional[str]) -> Optional[int]:
    if s is None:
        return None
    s = s.strip()
    if not s.isdigit():
        return None
    try:
        v = int(s)
    except ValueError:
        return None
    return v if 0 < v <= _LOW64 else None


# --------------------------------------------------------------------------------------- extraction


def _w3c(get: Getter) -> Optional[trace.SpanContext]:
    tp = get("traceparent")
    if not tp:
        return None
    tp = tp.strip().lower()
    parts = tp.split("-")
    if len(parts) < 4:
        return None
    version, tid, sid, flags = parts[0], parts[1], parts[2], parts[3]
    if len(version) != 2 or version == "ff" or (version == "00" and len(parts) != 4):
        return None
    trace_id = _hex(tid, 32)
    span_id = _hex(sid, 16)
    flag_bits = _hex(flags[:2], 2)
    if not trace_id or not span_id or flag_bits is None:
        return None
    ts = get("tracestate")
    if ts:
        members = [m.strip() for m in ts.split(",") if m.strip()]
        ts = ",".join(members[:32]) or None
    return trace.SpanContext(trace_id, span_id, bool(flag_bits & 1), ts or None, True)


def _datadog(get: Getter) -> Optional[trace.SpanContext]:
    low = _dec(get("x-datadog-trace-id"))
    parent = _dec(get("x-datadog-parent-id"))
    if not low or not parent:
        return None
    high = 0
    tags = get("x-datadog-tags") or ""
    for item in tags.split(","):
        if "=" in item:
            k, v = item.split("=", 1)
            if k.strip() == "_dd.p.tid":
                h = _hex(v.strip().lower(), 16)
                if h is not None:
                    high = h
    priority = get("x-datadog-sampling-priority")
    sampled: Optional[bool] = None
    if priority is not None and priority.strip().lstrip("-").isdigit():
        sampled = int(priority.strip()) > 0
    origin = get("x-datadog-origin") or None
    return trace.SpanContext((high << 64) | low, parent, sampled, None, True, None, origin)


def _b3_trace_id(s: str) -> Optional[int]:
    s = s.strip().lower()
    if len(s) == 16:
        return _hex(s, 16)
    return _hex(s, 32)


def _b3_single(get: Getter) -> Optional[trace.SpanContext]:
    raw = get("b3")
    if not raw:
        return None
    parts = raw.strip().split("-")
    if len(parts) < 2:
        return None
    trace_id = _b3_trace_id(parts[0])
    span_id = _hex(parts[1].strip().lower(), 16)
    if not trace_id or not span_id:
        return None
    sampled: Optional[bool] = None
    if len(parts) >= 3:
        flag = parts[2].strip().lower()
        sampled = True if flag in ("1", "d") else False if flag == "0" else None
    return trace.SpanContext(trace_id, span_id, sampled, None, True)


def _b3_multi(get: Getter) -> Optional[trace.SpanContext]:
    tid = get("x-b3-traceid")
    sid = get("x-b3-spanid")
    if not tid or not sid:
        return None
    trace_id = _b3_trace_id(tid)
    span_id = _hex(sid.strip().lower(), 16)
    if not trace_id or not span_id:
        return None
    sampled: Optional[bool] = None
    if (get("x-b3-flags") or "").strip() == "1":
        sampled = True
    else:
        s = (get("x-b3-sampled") or "").strip().lower()
        sampled = True if s in ("1", "true", "d") else False if s in ("0", "false") else None
    return trace.SpanContext(trace_id, span_id, sampled, None, True)


_EXTRACTORS: Dict[str, Callable[[Getter], Optional[trace.SpanContext]]] = {
    "tracecontext": _w3c,
    "datadog": _datadog,
    "b3": _b3_single,
    "b3multi": _b3_multi,
}


def extract_with(get: Getter) -> Optional[trace.SpanContext]:
    """Returns the first valid remote context found (configured styles first)."""
    for style in _extract_order:
        try:
            ctx = _EXTRACTORS[style](get)
        except Exception:
            ctx = None
        if ctx is not None:
            return ctx
    return None


def extract(headers: Any) -> Optional[trace.SpanContext]:
    """Extracts a remote span context from a header mapping (any case) or an iterable of pairs."""
    return extract_with(header_getter(headers))


def header_getter(headers: Any) -> Getter:
    lowered: Dict[str, str] = {}
    try:
        items: Iterable[Tuple[Any, Any]] = headers.items() if hasattr(headers, "items") else headers
        for k, v in items:
            if isinstance(k, bytes):
                k = k.decode("latin-1")
            if isinstance(v, bytes):
                v = v.decode("latin-1")
            key = str(k).lower()
            if key in ALL_HEADERS:
                lowered[key] = str(v)
    except Exception:
        pass
    return lowered.get


def environ_getter(environ: Mapping[str, Any]) -> Getter:
    def get(name: str) -> Optional[str]:
        v = environ.get("HTTP_" + name.upper().replace("-", "_"))
        return v if isinstance(v, str) else None

    return get


# ---------------------------------------------------------------------------------------- injection


def inject_with(span: Any, set_header: Setter, styles: Optional[Sequence[str]] = None) -> None:
    """Writes propagation headers for ``span`` (this fixes the trace's sampling decision)."""
    if not isinstance(span, trace.Span):
        return
    try:
        group = span._group
        sampled = group.decide()
        rate = group.rate if sampled and group.rate_known else None
        tid = span.trace_id
        sid = span.span_id
        for style in styles if styles is not None else _styles:
            if style == "tracecontext":
                set_header("traceparent", "00-%032x-%016x-%s" % (tid, sid, "01" if sampled else "00"))
                ts = with_threshold(group.trace_state, rate) if group.trace_state or (rate is not None and rate < 1.0) else None
                if ts:
                    set_header("tracestate", ts)
            elif style == "datadog":
                set_header("x-datadog-trace-id", str(tid & _LOW64))
                set_header("x-datadog-parent-id", str(sid))
                set_header("x-datadog-sampling-priority", "1" if sampled else "0")
                high = tid >> 64
                if high:
                    set_header("x-datadog-tags", "_dd.p.tid=%016x" % high)
                if group.origin:
                    set_header("x-datadog-origin", group.origin)
            elif style == "b3":
                set_header("b3", "%032x-%016x-%s" % (tid, sid, "1" if sampled else "0"))
            elif style == "b3multi":
                set_header("x-b3-traceid", "%032x" % tid)
                set_header("x-b3-spanid", "%016x" % sid)
                set_header("x-b3-sampled", "1" if sampled else "0")
    except Exception:
        pass


def inject(carrier: MutableMapping[str, str], span: Any = None) -> MutableMapping[str, str]:
    """Adds propagation headers for ``span`` (default: the active span) to ``carrier``."""
    target = span if span is not None else trace.current_span()

    def setter(k: str, v: str) -> None:
        carrier[k] = v

    inject_with(target, setter)
    return carrier


def headers_for(span: Any) -> List[Tuple[str, str]]:
    out: List[Tuple[str, str]] = []
    inject_with(span, lambda k, v: out.append((k, v)))
    return out
