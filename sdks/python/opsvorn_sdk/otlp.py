"""OTLP/HTTP JSON encoding (hex ids, integer enums, 64-bit integers as strings)."""

from __future__ import annotations

import base64
import json
import math
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

from . import ids
from .sampling import with_threshold

Scope = Tuple[str, str]
DEFAULT_SCOPE: Scope = ("opsvorn_sdk", "")


def any_value(v: Any) -> Dict[str, Any]:
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int):
        if -(1 << 63) <= v < (1 << 63):
            return {"intValue": str(v)}
        return {"stringValue": str(v)}
    if isinstance(v, float):
        if math.isfinite(v):
            return {"doubleValue": v}
        return {"stringValue": str(v)}
    if isinstance(v, str):
        return {"stringValue": v}
    if isinstance(v, (bytes, bytearray)):
        return {"bytesValue": base64.b64encode(bytes(v)).decode("ascii")}
    if isinstance(v, (list, tuple)):
        return {"arrayValue": {"values": [any_value(x) for x in v]}}
    if isinstance(v, Mapping):
        return {"kvlistValue": {"values": attributes(v)}}
    if v is None:
        return {}
    try:
        return {"stringValue": str(v)}
    except Exception:
        return {"stringValue": "<unprintable>"}


def attributes(attrs: Mapping[str, Any]) -> List[Dict[str, Any]]:
    return [{"key": str(k), "value": any_value(v)} for k, v in attrs.items() if v is not None]


def resource(attrs: Mapping[str, Any]) -> Dict[str, Any]:
    return {"attributes": attributes(attrs)}


def _scope(scope: Optional[Scope]) -> Dict[str, Any]:
    name, version = scope or DEFAULT_SCOPE
    out: Dict[str, Any] = {"name": name}
    if version:
        out["version"] = version
    return out


def encode_span(span: Any) -> Dict[str, Any]:
    attrs = dict(span.attributes)
    rate = span._rate
    if rate is not None:
        attrs["opsvorn.sample_rate"] = float(rate)
    out: Dict[str, Any] = {
        "traceId": ids.trace_id_hex(span.trace_id),
        "spanId": ids.span_id_hex(span.span_id),
        "name": span.name,
        "kind": span.kind,
        "startTimeUnixNano": str(span.start_time),
        "endTimeUnixNano": str(span.end_time or span.start_time),
        "attributes": attributes(attrs),
    }
    if span.parent_span_id:
        out["parentSpanId"] = ids.span_id_hex(span.parent_span_id)
    incoming = span._group.trace_state
    ts = with_threshold(incoming, rate) if incoming or (rate is not None and rate < 1.0) else None
    if ts:
        out["traceState"] = ts
    if span._dropped:
        out["droppedAttributesCount"] = span._dropped
    if span.events:
        out["events"] = [{"timeUnixNano": str(t), "name": n, "attributes": attributes(a)} for (n, t, a) in span.events]
    if span.links:
        links = []
        for (tid, sid, lts, a) in span.links:
            link: Dict[str, Any] = {"traceId": ids.trace_id_hex(tid), "spanId": ids.span_id_hex(sid), "attributes": attributes(a)}
            if lts:
                link["traceState"] = lts
            links.append(link)
        out["links"] = links
    if span.status_code:
        status: Dict[str, Any] = {"code": span.status_code}
        if span.status_message:
            status["message"] = span.status_message
        out["status"] = status
    return out


def encode_spans(resource_attrs: Mapping[str, Any], spans: Sequence[Any]) -> Dict[str, Any]:
    by_scope: Dict[Scope, List[Dict[str, Any]]] = {}
    for s in spans:
        by_scope.setdefault(s.scope or DEFAULT_SCOPE, []).append(encode_span(s))
    return {
        "resourceSpans": [
            {
                "resource": resource(resource_attrs),
                "scopeSpans": [{"scope": _scope(scope), "spans": items} for scope, items in by_scope.items()],
            }
        ]
    }


def encode_logs(resource_attrs: Mapping[str, Any], records: Sequence[Dict[str, Any]], scope: Scope = ("opsvorn_sdk.logging", "")) -> Dict[str, Any]:
    return {
        "resourceLogs": [
            {
                "resource": resource(resource_attrs),
                "scopeLogs": [{"scope": _scope(scope), "logRecords": list(records)}],
            }
        ]
    }


def encode_metrics(resource_attrs: Mapping[str, Any], scoped: Iterable[Tuple[Scope, List[Dict[str, Any]]]]) -> Dict[str, Any]:
    scope_metrics = [{"scope": _scope(scope), "metrics": metrics} for scope, metrics in scoped if metrics]
    return {"resourceMetrics": [{"resource": resource(resource_attrs), "scopeMetrics": scope_metrics}]}


def dumps(payload: Any) -> bytes:
    try:
        return json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("ascii")
    except ValueError:
        return json.dumps(_finite(payload), separators=(",", ":"), allow_nan=False).encode("ascii")


def _finite(v: Any) -> Any:
    if isinstance(v, float):
        return v if math.isfinite(v) else str(v)
    if isinstance(v, dict):
        return {k: _finite(x) for k, x in v.items()}
    if isinstance(v, list):
        return [_finite(x) for x in v]
    return v


def count_items(payload: Mapping[str, Any]) -> int:
    n = 0
    for rs in payload.get("resourceSpans", []):
        for ss in rs.get("scopeSpans", []):
            n += len(ss.get("spans", []))
    for rl in payload.get("resourceLogs", []):
        for sl in rl.get("scopeLogs", []):
            n += len(sl.get("logRecords", []))
    return n
