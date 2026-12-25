"""Custom metrics aggregated in-process and exported as OTLP metrics every 10 s.

``from opsvorn_sdk import metrics`` then ``metrics.increment("orders.placed", tags={"plan": "pro"})``.
The functions take the same arguments as DogStatsd (``tags`` may be a dict or a ``["k:v"]``
list; ``sample_rate`` is accepted and ignored because nothing is sampled), so
``from opsvorn_sdk import metrics as statsd`` replaces most ``datadog.statsd`` calls. Counters are
exported as delta sums, gauges as the last value of the interval, and histograms, distributions
and timings as exponential histograms (Opsvorn computes percentiles from the buckets). Calls before
``opsvorn_sdk.init()`` (or with the SDK disabled) are no-ops.
"""

from __future__ import annotations

import functools
import math
import threading
import time
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Tuple, TypeVar, Union

from . import _log

F = TypeVar("F", bound=Callable[..., Any])
Tags = Union[None, Mapping[str, Any], Iterable[str]]

SCOPE = ("opsvorn_sdk.metrics", "")
MAX_SERIES = 2000
MAX_TAGS = 32
MAX_NAME = 200
MAX_TAG_VALUE = 200
MAX_BUCKETS = 160
START_SCALE = 3
MIN_SCALE = -10

_COUNT, _GAUGE, _HIST = "count", "gauge", "hist"


class ExpHistogram:
    """Base-2 exponential histogram (OTLP layout): bucket ``i`` holds ``(b**i, b**(i+1)]``, ``b = 2**2**-scale``.

    Starts at scale 3 (about 9% wide buckets) and halves its resolution whenever more than 160
    buckets would be needed for either sign.
    """

    __slots__ = ("scale", "positive", "negative", "zero", "count", "sum", "min", "max")

    def __init__(self, scale: int = START_SCALE) -> None:
        self.scale = scale
        self.positive: Dict[int, int] = {}
        self.negative: Dict[int, int] = {}
        self.zero = 0
        self.count = 0
        self.sum = 0.0
        self.min = math.inf
        self.max = -math.inf

    def _index(self, v: float) -> int:
        # upper-inclusive buckets: exact powers of the base belong to the lower bucket
        return math.ceil(math.log2(v) * (2.0 ** self.scale)) - 1

    def record(self, value: float) -> None:
        v = float(value)
        if not math.isfinite(v):
            return
        self.count += 1
        self.sum += v
        if v < self.min:
            self.min = v
        if v > self.max:
            self.max = v
        if v == 0.0 or abs(v) < 1e-300:
            self.zero += 1
            return
        buckets = self.positive if v > 0 else self.negative
        idx = self._index(abs(v))
        c = buckets.get(idx)
        if c is not None:
            buckets[idx] = c + 1
            return
        buckets[idx] = 1
        while self.scale > MIN_SCALE and len(buckets) > 1 and (max(buckets) - min(buckets) + 1) > MAX_BUCKETS:
            self._downscale()
            buckets = self.positive if v > 0 else self.negative

    def _downscale(self) -> None:
        self.scale -= 1
        for name in ("positive", "negative"):
            old: Dict[int, int] = getattr(self, name)
            new: Dict[int, int] = {}
            for i, c in old.items():
                j = i >> 1
                new[j] = new.get(j, 0) + c
            setattr(self, name, new)

    @staticmethod
    def _buckets(b: Dict[int, int]) -> Dict[str, Any]:
        if not b:
            return {"offset": 0, "bucketCounts": []}
        lo, hi = min(b), max(b)
        return {"offset": lo, "bucketCounts": [str(b.get(i, 0)) for i in range(lo, hi + 1)]}

    def point(self, start_ns: int, now_ns: int, attrs: List[Dict[str, Any]]) -> Dict[str, Any]:
        p: Dict[str, Any] = {
            "startTimeUnixNano": str(start_ns),
            "timeUnixNano": str(now_ns),
            "count": str(self.count),
            "sum": self.sum,
            "scale": self.scale,
            "zeroCount": str(self.zero),
            "positive": self._buckets(self.positive),
            "negative": self._buckets(self.negative),
            "attributes": attrs,
        }
        if self.count:
            p["min"] = self.min
            p["max"] = self.max
        return p


def normalize_tags(tags: Tags) -> Tuple[Tuple[str, str], ...]:
    """``{"a": 1}`` or ``["a:1", "b"]`` -> sorted ``(("a", "1"), ("b", ""))``."""
    if not tags:
        return ()
    out: Dict[str, str] = {}
    if isinstance(tags, Mapping):
        items: Iterable[Tuple[Any, Any]] = tags.items()
    elif isinstance(tags, str):
        items = (_split_tag(t) for t in tags.split(","))
    else:
        items = (_split_tag(str(t)) for t in tags)
    for k, v in items:
        k = str(k).strip()
        if not k or v is None:
            continue
        out[k[:MAX_NAME]] = str(v)[:MAX_TAG_VALUE]
        if len(out) >= MAX_TAGS:
            break
    return tuple(sorted(out.items()))


def _split_tag(tag: str) -> Tuple[str, str]:
    tag = tag.strip()
    if ":" in tag:
        k, v = tag.split(":", 1)
        return k, v
    return tag, ""


class Registry:
    """Thread-safe aggregation of one export interval."""

    def __init__(self, max_series: int = MAX_SERIES) -> None:
        self.max_series = max_series
        self._lock = threading.Lock()
        self._series: Dict[Tuple[str, str, Tuple[Tuple[str, str], ...]], Any] = {}
        self._units: Dict[str, str] = {}
        self._start = time.time_ns()
        self.dropped = 0
        self._warned = False

    def _key(self, name: Any, kind: str, tags: Tags) -> Optional[Tuple[str, str, Tuple[Tuple[str, str], ...]]]:
        n = str(name).strip()[:MAX_NAME]
        if not n:
            return None
        return (n, kind, normalize_tags(tags))

    def _admit(self, key: Any) -> bool:
        if key in self._series:
            return True
        if len(self._series) >= self.max_series:
            self.dropped += 1
            if not self._warned:
                self._warned = True
                _log.warn("custom metrics: more than %d series in one interval; new series are dropped", self.max_series)
            return False
        return True

    def count(self, name: Any, value: float, tags: Tags) -> None:
        key = self._key(name, _COUNT, tags)
        if key is None:
            return
        v = float(value)
        if not math.isfinite(v):
            return
        with self._lock:
            if self._admit(key):
                self._series[key] = self._series.get(key, 0.0) + v

    def gauge(self, name: Any, value: float, tags: Tags) -> None:
        key = self._key(name, _GAUGE, tags)
        if key is None:
            return
        v = float(value)
        if not math.isfinite(v):
            return
        with self._lock:
            if self._admit(key):
                self._series[key] = v

    def hist(self, name: Any, value: float, tags: Tags, unit: Optional[str] = None) -> None:
        key = self._key(name, _HIST, tags)
        if key is None:
            return
        with self._lock:
            if self._admit(key):
                h = self._series.get(key)
                if h is None:
                    h = self._series[key] = ExpHistogram()
                    if unit:
                        self._units[key[0]] = unit
                h.record(value)

    def reset(self) -> None:
        with self._lock:
            self._series = {}
            self._start = time.time_ns()

    def after_fork(self) -> None:
        self._lock = threading.Lock()
        self.reset()

    def collect(self) -> List[Tuple[Tuple[str, str], List[Dict[str, Any]]]]:
        with self._lock:
            series, self._series = self._series, {}
            start, self._start = self._start, time.time_ns()
            units = dict(self._units)
        if not series:
            return []
        now = time.time_ns()
        by_name: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
        for (name, kind, tags), state in series.items():
            attrs = [{"key": k, "value": {"stringValue": v}} for k, v in tags]
            if kind == _COUNT:
                value = state
                p: Dict[str, Any] = {"startTimeUnixNano": str(start), "timeUnixNano": str(now), "attributes": attrs}
                if float(value).is_integer() and abs(value) < 2 ** 63:
                    p["asInt"] = str(int(value))
                else:
                    p["asDouble"] = value
            elif kind == _GAUGE:
                p = {"timeUnixNano": str(now), "asDouble": state, "attributes": attrs}
            else:
                p = state.point(start, now, attrs)
            by_name.setdefault((name, kind), []).append(p)
        out: List[Dict[str, Any]] = []
        for (name, kind), points in by_name.items():
            m: Dict[str, Any] = {"name": name}
            if kind == _COUNT:
                m["sum"] = {"aggregationTemporality": 1, "isMonotonic": True, "dataPoints": points}
            elif kind == _GAUGE:
                m["gauge"] = {"dataPoints": points}
            else:
                if units.get(name):
                    m["unit"] = units[name]
                m["exponentialHistogram"] = {"aggregationTemporality": 1, "dataPoints": points}
            out.append(m)
        return [(SCOPE, out)]


_registry: Optional[Registry] = None


def enable(registry: Optional[Registry] = None) -> Registry:
    """Called by ``opsvorn_sdk.init()``."""
    global _registry
    _registry = registry or Registry()
    return _registry


def disable() -> None:
    global _registry
    _registry = None


def registry() -> Optional[Registry]:
    return _registry


def _guard(fn: Callable[..., None]) -> Callable[..., None]:
    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> None:
        if _registry is None:
            return
        try:
            fn(*args, **kwargs)
        except Exception:
            _log.exception("metrics.%s failed", fn.__name__)

    return wrapper


@_guard
def increment(metric: str, value: float = 1, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Adds ``value`` to a counter (exported as a delta count)."""
    _registry.count(metric, value, tags)  # type: ignore[union-attr]


@_guard
def decrement(metric: str, value: float = 1, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Subtracts ``value`` from a counter."""
    _registry.count(metric, -value, tags)  # type: ignore[union-attr]


@_guard
def count(metric: str, value: float, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Adds ``value`` (any sign) to a counter."""
    _registry.count(metric, value, tags)  # type: ignore[union-attr]


@_guard
def gauge(metric: str, value: float, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Sets a gauge; the last value of each 10 s interval is exported."""
    _registry.gauge(metric, value, tags)  # type: ignore[union-attr]


@_guard
def histogram(metric: str, value: float, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Records a value into a histogram (count, sum, min, max and percentiles)."""
    _registry.hist(metric, value, tags)  # type: ignore[union-attr]


@_guard
def distribution(metric: str, value: float, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Same as ``histogram`` (Opsvorn computes global percentiles from the buckets)."""
    _registry.hist(metric, value, tags)  # type: ignore[union-attr]


@_guard
def timing(metric: str, value: float, tags: Tags = None, sample_rate: Optional[float] = None) -> None:
    """Records a duration in milliseconds."""
    _registry.hist(metric, value, tags, "ms")  # type: ignore[union-attr]


class timed:
    """Times a block or function: ``with metrics.timed("db.query"):`` or ``@metrics.timed("job")``.

    Records milliseconds (``use_ms=False`` records seconds like DogStatsd's default).
    """

    def __init__(self, metric: Optional[str] = None, tags: Tags = None, sample_rate: Optional[float] = None, use_ms: Optional[bool] = None) -> None:
        self.metric = metric
        self.tags = tags
        self.use_ms = use_ms is not False
        self._start: Optional[float] = None
        self.elapsed: Optional[float] = None

    def _record(self, start: float, name: Optional[str]) -> None:
        elapsed = time.perf_counter() - start
        value = elapsed * 1000.0 if self.use_ms else elapsed
        self.elapsed = value
        if _registry is not None and name:
            try:
                _registry.hist(name, value, self.tags, "ms" if self.use_ms else "s")
            except Exception:
                _log.exception("metrics.timed failed")

    def __enter__(self) -> "timed":
        self._start = time.perf_counter()
        return self

    def __exit__(self, *exc: Any) -> None:
        if self._start is not None:
            self._record(self._start, self.metric)
            self._start = None

    def start(self) -> "timed":
        return self.__enter__()

    def stop(self) -> None:
        self.__exit__(None, None, None)

    def __call__(self, fn: F) -> F:
        name = self.metric or "%s.%s" % (getattr(fn, "__module__", "app"), getattr(fn, "__qualname__", "function"))
        outer = self

        import inspect

        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                start = time.perf_counter()
                try:
                    return await fn(*args, **kwargs)
                finally:
                    outer._record(start, name)

            return async_wrapper  # type: ignore[return-value]

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            start = time.perf_counter()
            try:
                return fn(*args, **kwargs)
            finally:
                outer._record(start, name)

        return wrapper  # type: ignore[return-value]


def flush() -> None:
    """DogStatsd compatibility: metrics are flushed by the exporter (see ``opsvorn_sdk.flush``)."""
    from . import sdk

    sdk.flush()
