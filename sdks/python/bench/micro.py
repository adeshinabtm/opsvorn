"""Per-call cost of the SDK's operations and the export rate of one process.

    python bench/micro.py [--n 20000] [--json results.json]

The SDK is started in code (traces, log capture and injection, metrics; no remote sampling,
runtime metrics or profiler) and exports to a stub collector running in a child process, which
counts the spans, log records and counter increments it receives. For each operation:

- **app thread**: CPU time of the calling thread per call, which is what a request pays inline;
- **process**: CPU time of the whole process per call after a flush, so it also counts the
  exporter thread's encoding, gzip and HTTP;
- **exported**: what the collector received, which must match what was created.

Items are created in chunks below the queue limits with a flush after each chunk, so nothing is
dropped and the exporter sends full batches. The exporter line is the CPU the exporter thread
spends per span, and the spans per second that one core can export at that cost.
"""

from __future__ import annotations

import argparse
import gc
import gzip
import http.client
import json
import logging
import multiprocessing
import os
import platform
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Optional

BENCH_DIR = os.path.dirname(os.path.abspath(__file__))
SDK_DIR = os.path.dirname(BENCH_DIR)
CHUNK = 1000
COUNTER = "micro.orders"


class _Collector(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    counts: Dict[str, float] = {}

    def _reply(self) -> None:
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        path = self.path.split("?", 1)[0]
        out = b"{}"
        if path == "/__counts":
            out = json.dumps(self.counts).encode()
            self.counts.clear()
        elif self.command == "POST" and path.startswith("/v1/"):
            self._count(path, json.loads(body))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def _count(self, path: str, doc: Dict[str, Any]) -> None:
        c = self.counts
        if path == "/v1/traces":
            for rs in doc.get("resourceSpans", []):
                for ss in rs.get("scopeSpans", []):
                    c["spans"] = c.get("spans", 0) + len(ss.get("spans", []))
        elif path == "/v1/logs":
            for rl in doc.get("resourceLogs", []):
                for sl in rl.get("scopeLogs", []):
                    c["logs"] = c.get("logs", 0) + len(sl.get("logRecords", []))
        elif path == "/v1/metrics":
            for rm in doc.get("resourceMetrics", []):
                for sm in rm.get("scopeMetrics", []):
                    for m in sm.get("metrics", []):
                        if m.get("name") == COUNTER:
                            for p in m.get("sum", {}).get("dataPoints", []):
                                c["increments"] = c.get("increments", 0) + float(p.get("asInt") or p.get("asDouble") or 0)

    do_GET = do_POST = _reply

    def log_message(self, *args: Any) -> None:
        pass


def _serve(port: Any) -> None:
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Collector)
    server.daemon_threads = True
    port.value = server.server_address[1]
    server.serve_forever()


def _counts(port: int) -> Dict[str, float]:
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request("GET", "/__counts")
        counts: Dict[str, float] = json.loads(conn.getresponse().read())
        return counts
    finally:
        conn.close()


def _measure(n: int, op: Callable[[int], None], flush: Optional[Callable[[], Any]]) -> Dict[str, float]:
    gc.collect()
    t0, p0 = time.thread_time(), time.process_time()
    thread = 0.0
    for start in range(0, n, CHUNK):
        for i in range(start, min(n, start + CHUNK)):
            op(i)
        if flush is not None:
            t1 = time.thread_time()
            thread += t1 - t0
            flush()
            t0 = time.thread_time()
    thread += time.thread_time() - t0
    return {"app_us": thread / n * 1e6, "process_us": (time.process_time() - p0) / n * 1e6}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--n", type=int, default=20000, help="calls per operation")
    parser.add_argument("--json", help="also write the results to this file")
    args = parser.parse_args()

    port_value = multiprocessing.get_context("spawn").Value("i", 0)
    collector = multiprocessing.get_context("spawn").Process(target=_serve, args=(port_value,), daemon=True)
    collector.start()
    deadline = time.monotonic() + 30
    while not port_value.value and time.monotonic() < deadline:
        time.sleep(0.05)
    port = port_value.value
    if not port:
        print("the stub collector did not start", file=sys.stderr)
        return 1

    log = logging.getLogger("micro")
    log.setLevel(logging.INFO)
    log.addHandler(logging.NullHandler())
    log.propagate = False
    results: Dict[str, Dict[str, Any]] = {}
    try:
        # Before the SDK starts: the cost of a logging call on its own, for comparison.
        results["log.info() without the SDK"] = _measure(args.n, lambda i: log.info("order %s placed", i), None)

        sys.path.insert(0, SDK_DIR)
        import opsvorn_sdk
        from opsvorn_sdk import SpanKind, metrics, tracer

        opsvorn_sdk.init(
            endpoint="http://127.0.0.1:%d" % port,
            ingest_key="bench",
            service="micro",
            remote_sampling=False,
            runtime_metrics=False,
            startup_logs=False,
            flush_interval=60,
            instrumentations="-http.client",  # the benchmark's own requests to the collector
        )
        flush = lambda: opsvorn_sdk.flush(30)  # noqa: E731
        flush()
        _counts(port)

        attrs = {"http.request.method": "GET", "http.route": "/orders/{id}", "http.response.status_code": 200}

        def span(i: int) -> None:
            with tracer.start_as_current_span("GET /orders/{id}", kind=SpanKind.SERVER, attributes=attrs) as s:
                s.set_attribute("order.id", i)

        def logged(i: int) -> None:
            log.info("order %s placed", i)

        def increment(i: int) -> None:
            metrics.increment(COUNTER, tags={"plan": "pro"})

        def histogram(i: int) -> None:
            metrics.histogram("micro.latency", i % 1000, tags={"plan": "pro"})

        results["span (start, 4 attributes, end)"] = _measure(args.n, span, flush)
        results["span (start, 4 attributes, end)"]["exported"] = _counts(port).get("spans", 0)
        with tracer.start_as_current_span("logs"):
            results["log.info() captured, in a span"] = _measure(args.n, logged, flush)
        results["log.info() captured, in a span"]["exported"] = _counts(port).get("logs", 0)
        results["metrics.increment()"] = _measure(args.n, increment, None)
        flush()
        results["metrics.increment()"]["exported"] = _counts(port).get("increments", 0)
        results["metrics.histogram()"] = _measure(args.n, histogram, None)
        flush()
        opsvorn_sdk.shutdown()
    finally:
        collector.terminate()
        collector.join(5)

    span_row = results["span (start, 4 attributes, end)"]
    exporter_us = span_row["process_us"] - span_row["app_us"]
    print("opsvorn-sdk micro benchmark: %d calls per operation, Python %s, %s %s, %d CPUs, load average %.1f" % (
        args.n, platform.python_version(), platform.system(), platform.machine(), os.cpu_count() or 0, os.getloadavg()[0]))
    print()
    print("| Operation | App thread CPU per call (µs) | Process CPU per call (µs) | Exported |")
    print("|---|---|---|---|")
    for name, r in results.items():
        exported = "%d of %d" % (r["exported"], args.n) if "exported" in r else "-"
        print("| %s | %.1f | %.1f | %s |" % (name, r["app_us"], r["process_us"], exported))
    print()
    print("Exporter: %.1f µs of CPU per span (encode, gzip, send), about %d spans/s per core." % (exporter_us, 1e6 / exporter_us if exporter_us > 0 else 0))
    if args.json:
        with open(args.json, "w") as f:
            json.dump({"n": args.n, "python": platform.python_version(), "results": results, "exporter_us_per_span": exporter_us}, f, indent=2)
    lost = [n for n, r in results.items() if "exported" in r and r["exported"] != args.n]
    if lost:
        print("not everything was exported: %s" % ", ".join(lost), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
