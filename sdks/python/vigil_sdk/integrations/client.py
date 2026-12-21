"""HTTP client spans shared by the client integrations."""

from __future__ import annotations

from typing import Any, Callable, Dict, Optional

from .. import context, propagation, trace
from ..trace import Span, SpanKind, StatusCode

PROPAGATION_HEADERS = ("traceparent", "x-datadog-trace-id", "b3", "x-b3-traceid")


def should_trace() -> bool:
    """False when tracing is off, suppressed, or an outer client integration covers this call."""
    return trace.is_enabled() and not context.is_suppressed() and not context.in_client_span()


def clean_url(url: str) -> str:
    """``url`` without credentials, query string or fragment."""
    try:
        cut = len(url)
        for sep in ("?", "#"):
            i = url.find(sep)
            if 0 <= i < cut:
                cut = i
        url = url[:cut]
        scheme_end = url.find("://")
        if scheme_end > 0:
            rest = url[scheme_end + 3:]
            slash = rest.find("/")
            authority = rest if slash < 0 else rest[:slash]
            if "@" in authority:
                url = url[: scheme_end + 3] + authority.rsplit("@", 1)[1] + ("" if slash < 0 else rest[slash:])
        return url[:2048]
    except Exception:
        return ""


def build_url(scheme: str, host: str, port: Any, target: str) -> str:
    if target.startswith(("http://", "https://")):
        return clean_url(target)
    default = 443 if scheme == "https" else 80
    shown = "[%s]" % host if ":" in host and not host.startswith("[") else host
    authority = shown if not port or int(port) == default else "%s:%s" % (shown, port)
    path = target if target.startswith("/") else "/" + target
    return clean_url("%s://%s%s" % (scheme, authority, path))


def start(method: str, url: str, host: Optional[str], port: Any, component: str) -> Optional[Span]:
    try:
        method = str(method or "GET").upper()
        attrs: Dict[str, Any] = {"http.request.method": method, "url.full": url, "component": component}
        if host:
            attrs["server.address"] = str(host).lower()[:255]
        if port:
            try:
                attrs["server.port"] = int(port)
            except (TypeError, ValueError):
                pass
        span = trace.start_span(method, SpanKind.CLIENT, attrs)
        return span if isinstance(span, Span) else None
    except Exception:
        return None


def has_propagation(headers: Any) -> bool:
    """True when the caller already set trace headers (they are left alone)."""
    try:
        if isinstance(headers, dict):
            return any(str(k).lower() in PROPAGATION_HEADERS for k in headers)
        return any(h in headers for h in PROPAGATION_HEADERS)
    except Exception:
        return False


def inject(span: Span, set_header: Callable[[str, str], None]) -> None:
    propagation.inject_with(span, set_header)


def finish(span: Span, status: Any) -> None:
    try:
        code = int(status)
        span.set_attribute("http.response.status_code", code)
        if code >= 400:
            span.set_status(StatusCode.ERROR)
    except (TypeError, ValueError):
        pass
    finally:
        span.end()


def fail(span: Span, exc: BaseException) -> None:
    try:
        if trace._should_record(exc):
            span.record_exception(exc, escaped=True)
    finally:
        span.end()
