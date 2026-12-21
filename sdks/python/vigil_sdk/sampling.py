"""Head sampling: consistent probability sampling, parent-based decisions and remote strategies.

A trace is kept when the low 56 bits of its trace id (or the ``rv`` value in the ``ot`` tracestate
entry) are >= the rejection threshold ``T = round((1 - rate) * 2**56)``. That is the W3C/OTel
consistent probability rule, so every SDK that follows it keeps the same traces, and the threshold
travels downstream as ``tracestate: ot=th:<hex>``.
"""

from __future__ import annotations

import fnmatch
import json
import time
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple

from . import _log

P56 = 1 << 56
MASK56 = P56 - 1


def threshold_for(rate: float) -> int:
    if rate >= 1.0:
        return 0
    if rate <= 0.0:
        return P56
    return min(P56, max(0, int(round((1.0 - rate) * P56))))


def rate_for_threshold(threshold: int) -> float:
    if threshold <= 0:
        return 1.0
    if threshold >= P56:
        return 0.0
    return 1.0 - threshold / P56


def encode_threshold(threshold: int) -> str:
    return format(min(threshold, MASK56), "014x").rstrip("0") or "0"


def decode_threshold(value: str) -> Optional[int]:
    v = value.strip().lower()
    if not v or len(v) > 14 or any(c not in "0123456789abcdef" for c in v):
        return None
    return int(v.ljust(14, "0"), 16)


def randomness(trace_id: int, rv: Optional[int] = None) -> int:
    return rv if rv is not None else (trace_id & MASK56)


def is_sampled(trace_id: int, rate: float, rv: Optional[int] = None) -> bool:
    if rate >= 1.0:
        return True
    if rate <= 0.0:
        return False
    return randomness(trace_id, rv) >= threshold_for(rate)


# ------------------------------------------------------------------------------------- tracestate


def parse_ot_entry(trace_state: Optional[str]) -> Dict[str, str]:
    """Returns the sub-keys of the ``ot`` tracestate entry (``th``, ``rv``, ...)."""
    if not trace_state:
        return {}
    for member in trace_state.split(","):
        member = member.strip()
        if member.startswith("ot="):
            out: Dict[str, str] = {}
            for part in member[3:].split(";"):
                if ":" in part:
                    k, v = part.split(":", 1)
                    out[k.strip()] = v.strip()
            return out
    return {}


def rate_from_tracestate(trace_state: Optional[str]) -> Optional[float]:
    th = parse_ot_entry(trace_state).get("th")
    if th is None:
        return None
    t = decode_threshold(th)
    return None if t is None else rate_for_threshold(t)


def rv_from_tracestate(trace_state: Optional[str]) -> Optional[int]:
    rv = parse_ot_entry(trace_state).get("rv")
    if rv and len(rv) == 14:
        try:
            return int(rv, 16)
        except ValueError:
            return None
    return None


def with_threshold(trace_state: Optional[str], rate: Optional[float]) -> str:
    """Returns ``trace_state`` with the ``ot`` entry first and ``th`` set (or removed when ``rate`` is None)."""
    entries: List[str] = []
    ot: Dict[str, str] = {}
    for member in (trace_state or "").split(","):
        member = member.strip()
        if not member:
            continue
        if member.startswith("ot="):
            for part in member[3:].split(";"):
                if ":" in part:
                    k, v = part.split(":", 1)
                    ot[k.strip()] = v.strip()
        else:
            entries.append(member)
    if rate is None:
        ot.pop("th", None)
    else:
        ot["th"] = encode_threshold(threshold_for(rate))
    head = ["ot=" + ";".join(k + ":" + v for k, v in ot.items())] if ot else []
    return ",".join((head + entries)[:32])


# --------------------------------------------------------------------------------- remote sampling


class RemoteStrategy:
    """A Jaeger remote sampling strategy as served by ``GET /sampling?service=``."""

    def __init__(self, data: Mapping[str, Any]) -> None:
        self.default: Optional[float] = None
        self.operations: List[Tuple[str, float]] = []
        op = data.get("operationSampling") or data.get("operation_sampling")
        if isinstance(op, Mapping):
            d = _rate(op.get("defaultSamplingProbability", op.get("default_sampling_probability")))
            if d is not None:
                self.default = d
            for entry in op.get("perOperationStrategies") or op.get("per_operation_strategies") or []:
                if not isinstance(entry, Mapping):
                    continue
                name = entry.get("operation")
                ps = entry.get("probabilisticSampling") or entry.get("probabilistic_sampling") or {}
                r = _rate(ps.get("samplingRate", ps.get("sampling_rate"))) if isinstance(ps, Mapping) else None
                if isinstance(name, str) and name and r is not None:
                    self.operations.append((name, r))
        if self.default is None:
            ps = data.get("probabilisticSampling") or data.get("probabilistic_sampling")
            if isinstance(ps, Mapping):
                self.default = _rate(ps.get("samplingRate", ps.get("sampling_rate")))

    @property
    def usable(self) -> bool:
        return self.default is not None or bool(self.operations)

    def rate_for(self, candidates: List[str]) -> Optional[float]:
        for pattern, rate in self.operations:
            wildcard = "*" in pattern or "?" in pattern
            for c in candidates:
                if c == pattern or (wildcard and fnmatch.fnmatchcase(c, pattern)):
                    return rate
        return self.default


def _rate(v: Any) -> Optional[float]:
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    if f != f:
        return None
    return min(1.0, max(0.0, f))


# Returns (status, headers (lower-case keys), body bytes) or raises on network errors.
Fetch = Callable[[str, Dict[str, str]], Tuple[int, Dict[str, str], bytes]]


class Sampler:
    """Chooses the sampling rate for new local root spans."""

    def __init__(self, local_rate: float, service: str, remote_enabled: bool, poll_interval: float = 60.0, env: Optional[str] = None) -> None:
        self.local_rate = local_rate
        self.service = service
        self.env = env
        self.remote_enabled = remote_enabled
        self.poll_interval = poll_interval
        self.strategy: Optional[RemoteStrategy] = None
        self.etag: Optional[str] = None
        self.next_poll = 0.0
        self.last_status: Optional[int] = None

    def root_rate(self, name: str, attributes: Mapping[str, Any]) -> float:
        strategy = self.strategy
        if strategy is not None:
            candidates = [name]
            method = attributes.get("http.request.method") or attributes.get("http.method")
            route = attributes.get("http.route")
            if method and route:
                candidates.append(str(method) + " " + str(route))
            if route:
                candidates.append(str(route))
            r = strategy.rate_for(candidates)
            if r is not None:
                return r
        return self.local_rate

    def due(self, now: Optional[float] = None) -> bool:
        return self.remote_enabled and (time.monotonic() if now is None else now) >= self.next_poll

    def poll(self, fetch: Fetch) -> None:
        """Fetches the strategy (in the exporter thread); keeps the last one on network errors."""
        from urllib.parse import quote

        self.next_poll = time.monotonic() + self.poll_interval
        headers: Dict[str, str] = {"Accept": "application/json"}
        if self.etag:
            headers["If-None-Match"] = self.etag
        try:
            path = "/sampling?service=" + quote(self.service, safe="")
            if self.env:
                path += "&env=" + quote(self.env, safe="")
            status, resp_headers, body = fetch(path, headers)
        except Exception as e:  # network error: keep the last strategy
            _log.debug("remote sampling poll failed: %s", e)
            return
        self.last_status = status
        max_age = _max_age(resp_headers.get("cache-control"))
        if max_age is not None:
            self.next_poll = time.monotonic() + max(self.poll_interval, min(max_age, 3600.0))
        if status == 304:
            return
        if status == 404:
            if self.strategy is not None:
                _log.debug("remote sampling strategy removed; using local sample rate %s", self.local_rate)
            self.strategy = None
            self.etag = None
            return
        if 200 <= status < 300:
            try:
                data = json.loads(body.decode("utf-8") or "{}")
            except Exception:
                _log.debug("remote sampling: invalid JSON")
                return
            strategy = RemoteStrategy(data) if isinstance(data, Mapping) else None
            if strategy is not None and strategy.usable:
                self.strategy = strategy
                self.etag = resp_headers.get("etag")
                _log.debug("remote sampling strategy: default=%s operations=%d", strategy.default, len(strategy.operations))
            else:
                self.strategy = None
                self.etag = None


def _max_age(cache_control: Optional[str]) -> Optional[float]:
    if not cache_control:
        return None
    for part in cache_control.split(","):
        part = part.strip().lower()
        if part.startswith("max-age="):
            try:
                return float(part[8:])
            except ValueError:
                return None
    return None
