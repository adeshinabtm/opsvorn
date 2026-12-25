"""Spans per second an Opsvorn server accepts from one SDK process.

    OPSVORN_ENDPOINT=https://opsvorn.example.com OPSVORN_INGEST_KEY=vgi_... python bench/intake.py [--rounds 10] [--traces 500]

Each round creates ``--traces`` traces of four spans (a server span ``GET /bench/{id}`` with three
database client spans), then flushes and waits until Opsvorn has answered every export request. The
exporter sends them as gzipped OTLP/JSON over one keep-alive connection, in batches of up to 512
spans. It prints:

- **accepted**: spans per second of flush time, the rate the server takes one connection's
  exports at;
- **end to end**: spans per second including creating them in this process;
- **lost**: spans created but not accepted (dropped from the queue or rejected).

The spans go to the service ``sdk-throughput`` (``OPSVORN_SERVICE`` overrides it), so its request
count in Opsvorn can be compared with the number of traces sent.
"""

from __future__ import annotations

import argparse
import os
import sys
import time

SDK_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def main() -> int:
    parser = argparse.ArgumentParser(description="Spans per second an Opsvorn server accepts from one SDK process.")
    parser.add_argument("--rounds", type=int, default=10, help="rounds, each followed by a flush (default 10)")
    parser.add_argument("--traces", type=int, default=500, help="traces of 4 spans per round (default 500)")
    args = parser.parse_args()
    if not os.environ.get("OPSVORN_ENDPOINT"):
        print("set OPSVORN_ENDPOINT (and OPSVORN_INGEST_KEY) to the Opsvorn server to measure", file=sys.stderr)
        return 2
    for name, value in (
        ("OPSVORN_SERVICE", "sdk-throughput"),
        ("OPSVORN_REMOTE_SAMPLING", "false"),
        ("OPSVORN_RUNTIME_METRICS", "false"),
        ("OPSVORN_STARTUP_LOGS", "false"),
    ):
        os.environ.setdefault(name, value)

    sys.path.insert(0, SDK_DIR)
    from opsvorn_sdk import SpanKind, sdk, tracer

    sdk.init()
    exporter = sdk._exporter
    if exporter is None:
        print("the SDK is disabled (OPSVORN_ENABLED=false)", file=sys.stderr)
        return 2
    server = {"http.request.method": "GET", "http.route": "/bench/{id}", "http.response.status_code": 200}
    query = {"db.system": "postgresql", "db.name": "bench", "db.statement": "SELECT * FROM items WHERE id = %s"}
    created = 0
    flushing = 0.0
    complete = True
    started = time.perf_counter()
    for _ in range(args.rounds):
        for _ in range(args.traces):
            with tracer.start_as_current_span("GET /bench/{id}", kind=SpanKind.SERVER, attributes=server):
                for _ in range(3):
                    with tracer.start_as_current_span("SELECT items", kind=SpanKind.CLIENT, attributes=query):
                        pass
            created += 4
        flush_started = time.perf_counter()
        complete = sdk.flush(120) and complete
        flushing += time.perf_counter() - flush_started
    total = time.perf_counter() - started

    accepted = exporter.totals["spans"]
    requests = exporter.totals["requests"]
    print("spans:       %d created, %d accepted, %d lost" % (created, accepted, created - accepted))
    print("requests:    %d (%.0f spans each)" % (requests, accepted / max(requests, 1)))
    print("accepted:    %.0f spans/s (%.2f s of flushing)" % (accepted / flushing if flushing else 0.0, flushing))
    print("end to end:  %.0f spans/s (%.2f s)" % (accepted / total if total else 0.0, total))
    if exporter.totals["errors"] or not complete:
        print("export errors: %d%s" % (exporter.totals["errors"], "" if complete else ", a flush timed out"), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
