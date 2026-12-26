"""Test helpers: a local OTLP/HTTP collector built on ``http.server`` and decoded views of what it got.

Run the suite from ``sdks/python``::

    python3 -m unittest discover -s tests -t .
"""

from __future__ import annotations

import contextlib
import gzip
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple

SDK_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
_CONFIG_PREFIXES = ("OPSVORN_", "OTEL_", "DD_")

# The suite must not pick up the developer's own SDK settings.
for _key in [k for k in os.environ if k.startswith(_CONFIG_PREFIXES)]:
    del os.environ[_key]


def value(v: Optional[Dict[str, Any]]) -> Any:
    """Decodes an OTLP ``AnyValue``."""
    if not v:
        return None
    if "stringValue" in v:
        return v["stringValue"]
    if "intValue" in v:
        return int(v["intValue"])
    if "doubleValue" in v:
        return float(v["doubleValue"])
    if "boolValue" in v:
        return v["boolValue"]
    if "arrayValue" in v:
        return [value(x) for x in v["arrayValue"].get("values", [])]
    if "kvlistValue" in v:
        return {kv["key"]: value(kv.get("value")) for kv in v["kvlistValue"].get("values", [])}
    return v.get("bytesValue")


def attributes(items: Optional[Sequence[Dict[str, Any]]]) -> Dict[str, Any]:
    return {a["key"]: value(a.get("value")) for a in items or []}


class Request:
    def __init__(self, method: str, path: str, query: str, headers: Dict[str, str], raw: bytes, body: Any) -> None:
        self.method = method
        self.path = path
        self.query = query
        self.headers = headers
        self.raw = raw
        self.body = body


class Collector:
    """Records every request; POST responses come from ``responses`` (FIFO, default 200 ``{}``)."""

    def __init__(self) -> None:
        self.requests: List[Request] = []
        self.responses: List[Tuple[int, Dict[str, str], bytes]] = []
        self.sampling: Optional[Dict[str, Any]] = None
        self.probes: Optional[List[Dict[str, Any]]] = None
        self.cond = threading.Condition()
        collector = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:
                pass

            def do_GET(self) -> None:
                collector._handle(self, "GET")

            def do_POST(self) -> None:
                collector._handle(self, "POST")

        class Server(ThreadingHTTPServer):
            daemon_threads = True

            def handle_error(self, request: Any, client_address: Any) -> None:
                # An app killed by its test resets its keep-alive connection; that is not an error.
                if not isinstance(sys.exc_info()[1], ConnectionError):
                    super().handle_error(request, client_address)

        self.server = Server(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.url = "http://127.0.0.1:%d" % self.port
        self._thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _handle(self, h: BaseHTTPRequestHandler, method: str) -> None:
        length = int(h.headers.get("Content-Length") or 0)
        raw = h.rfile.read(length) if length else b""
        data = raw
        if (h.headers.get("Content-Encoding") or "").lower() == "gzip":
            data = gzip.decompress(raw)
        try:
            body = json.loads(data.decode("utf-8")) if data else None
        except ValueError:
            body = None
        path, _, query = h.path.partition("?")
        headers = {k.lower(): v for k, v in h.headers.items()}
        with self.cond:
            if method == "GET":
                if path == "/v1/debugger/probes" and self.probes is not None:
                    etag = '"%s"' % hashlib.sha1(json.dumps(self.probes).encode()).hexdigest()
                    if headers.get("if-none-match") == etag:
                        reply = (304, {"ETag": etag}, b"")
                    else:
                        reply = (200, {"Content-Type": "application/json", "ETag": etag}, json.dumps({"probes": self.probes}).encode())
                elif self.sampling is not None:
                    reply = (200, {"Content-Type": "application/json"}, json.dumps(self.sampling).encode())
                else:
                    reply = (404, {}, b"")
            elif self.responses:
                reply = self.responses.pop(0)
            else:
                reply = (200, {"Content-Type": "application/json"}, b"{}")
            self.requests.append(Request(method, path, query, headers, raw, body))
            self.cond.notify_all()
        status, reply_headers, reply_body = reply
        h.send_response(status)
        for k, v in reply_headers.items():
            h.send_header(k, v)
        h.send_header("Content-Length", str(len(reply_body)))
        h.end_headers()
        h.wfile.write(reply_body)

    # ------------------------------------------------------------------------------ views

    def clear(self) -> None:
        with self.cond:
            self.requests.clear()
            self.responses.clear()

    def posts(self, path: str) -> List[Request]:
        with self.cond:
            return [r for r in self.requests if r.method == "POST" and r.path == path]

    def wait(self, predicate: Callable[[], Any], timeout: float = 5.0) -> bool:
        deadline = time.monotonic() + timeout
        with self.cond:
            while not predicate():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self.cond.wait(min(remaining, 0.1))
        return True

    def spans(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for r in self.posts("/v1/traces"):
            for rs in (r.body or {}).get("resourceSpans", []):
                resource = attributes(rs.get("resource", {}).get("attributes"))
                for ss in rs.get("scopeSpans", []):
                    scope = (ss.get("scope") or {}).get("name")
                    for s in ss.get("spans", []):
                        out.append(
                            {
                                "name": s["name"],
                                "trace_id": s["traceId"],
                                "span_id": s["spanId"],
                                "parent": s.get("parentSpanId") or None,
                                "kind": s.get("kind"),
                                "start": int(s["startTimeUnixNano"]),
                                "end": int(s["endTimeUnixNano"]),
                                "attributes": attributes(s.get("attributes")),
                                "events": [{"name": e["name"], "attributes": attributes(e.get("attributes"))} for e in s.get("events", [])],
                                "status": s.get("status") or {},
                                "resource": resource,
                                "scope": scope,
                            }
                        )
        return out

    def logs(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for r in self.posts("/v1/logs"):
            for rl in (r.body or {}).get("resourceLogs", []):
                resource = attributes(rl.get("resource", {}).get("attributes"))
                for sl in rl.get("scopeLogs", []):
                    for rec in sl.get("logRecords", []):
                        out.append(
                            {
                                "body": value(rec.get("body")),
                                "severity": rec.get("severityNumber"),
                                "level": rec.get("severityText"),
                                "trace_id": rec.get("traceId"),
                                "span_id": rec.get("spanId"),
                                "attributes": attributes(rec.get("attributes")),
                                "resource": resource,
                            }
                        )
        return out

    def metrics(self) -> List[Dict[str, Any]]:
        out: List[Dict[str, Any]] = []
        for r in self.posts("/v1/metrics"):
            for rm in (r.body or {}).get("resourceMetrics", []):
                resource = attributes(rm.get("resource", {}).get("attributes"))
                for sm in rm.get("scopeMetrics", []):
                    scope = (sm.get("scope") or {}).get("name")
                    for m in sm.get("metrics", []):
                        kind = next(k for k in ("gauge", "sum", "histogram", "exponentialHistogram") if k in m)
                        out.append({"name": m["name"], "unit": m.get("unit"), "kind": kind, "data": m[kind], "scope": scope, "resource": resource})
        return out


def spans_named(spans: List[Dict[str, Any]], name: str) -> List[Dict[str, Any]]:
    return [s for s in spans if s["name"] == name]


def frames_of(span: Dict[str, Any]) -> List[Dict[str, Any]]:
    for event in span["events"]:
        if event["name"] == "exception" and "opsvorn.exception.frames" in event["attributes"]:
            return json.loads(event["attributes"]["opsvorn.exception.frames"])
    return []


# ------------------------------------------------------------------------------------- the SDK

_collector: Optional[Collector] = None


def sdk() -> Collector:
    """Starts the SDK once for this test process, exporting to a local collector.

    Nothing is exported on a timer: tests call ``flush()`` and read what the collector got."""
    global _collector
    if _collector is None:
        import opsvorn_sdk

        _collector = Collector()
        opsvorn_sdk.init(
            endpoint=_collector.url,
            ingest_key="test-key",
            service="sdk-tests",
            env="test",
            version="1.2.3",
            remote_sampling=False,
            startup_logs=False,
            runtime_metrics=False,
            flush_interval=3600,
            metrics_interval=3600,
            sample_rate=1.0,
        )
    return _collector


def flush() -> Collector:
    import opsvorn_sdk

    collector = sdk()
    if not opsvorn_sdk.flush(10):
        raise AssertionError("opsvorn_sdk.flush() timed out")
    return collector


@contextlib.contextmanager
def captured_spans(rate: float = 1.0) -> Iterator[List[Any]]:
    """Routes finished spans to a list (no exporter) with a local sample ``rate``."""
    from opsvorn_sdk import sampling, trace

    saved = (trace._sampler, trace._sink, trace._enabled)
    out: List[Any] = []
    trace.configure(sampling.Sampler(rate, "unit", False), out.append)
    try:
        yield out
    finally:
        trace._sampler, trace._sink, trace._enabled = saved


def child_env(extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith(_CONFIG_PREFIXES)}
    env["PYTHONPATH"] = SDK_ROOT
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    env.pop("PYTHONSTARTUP", None)
    env.update(extra or {})
    return env


def run_python(args: Sequence[str], env: Optional[Dict[str, str]] = None, launcher: bool = False, timeout: float = 60.0, cwd: Optional[str] = None) -> "subprocess.CompletedProcess[str]":
    """Runs ``python args`` (under ``opsvorn-run`` when ``launcher``) and captures its output."""
    cmd = [sys.executable]
    if launcher:
        cmd += ["-m", "opsvorn_sdk", sys.executable]
    cmd += list(args)
    return subprocess.run(cmd, env=child_env(env), cwd=cwd or SDK_ROOT, capture_output=True, text=True, timeout=timeout)


def module_available(name: str) -> bool:
    import importlib.util

    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False
