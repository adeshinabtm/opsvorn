"""Overhead benchmark: the Flask app in ``app.py`` uninstrumented, with Opsvorn and with ddtrace.

    python bench/bench.py --python /path/to/venv/bin/python [--rounds 3] [--duration 10]

The venv needs Flask and gunicorn, plus ddtrace for the ddtrace modes (skipped when it is not
installed); the Opsvorn SDK is loaded from this source tree. Every mode serves the app with
``gunicorn --workers 1 --worker-class gthread --threads 4`` on 127.0.0.1:14009, and each request
runs one SQLite query and logs one line. A stub collector on 127.0.0.1:14209 answers every export
(OTLP, the Datadog agent API, profiles) with 200, so both SDKs do all their export work without
a backend. Modes run in a rotated order each round; the table shows the median of the rounds.

Load: ``--concurrency`` client processes on keep-alive connections for ``--duration`` seconds
after a ``--warmup``. Latency is measured by the client (request sent to response read). Worker
CPU per request is the gunicorn worker's user + system CPU time over the measured run (including
the SDK's background threads) divided by the requests served; it is the figure least distorted by
other load on the machine. RSS is the worker's resident memory after the run.
"""

from __future__ import annotations

import argparse
import http.client
import json
import multiprocessing
import os
import platform
import signal
import socket
import statistics
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple

BENCH_DIR = os.path.dirname(os.path.abspath(__file__))
SDK_DIR = os.path.dirname(BENCH_DIR)

MODES: Dict[str, Tuple[str, Dict[str, str]]] = {
    "baseline": ("Uninstrumented", {}),
    "opsvorn": ("Opsvorn SDK", {}),
    # ddtrace's defaults ship neither logs nor runtime metrics; this is Opsvorn configured the same way.
    "opsvorn-traces": ("Opsvorn SDK, traces only", {"OPSVORN_LOGS_CAPTURE": "false", "OPSVORN_RUNTIME_METRICS": "false"}),
    "opsvorn-profiling": ("Opsvorn SDK + profiler", {"OPSVORN_PROFILING": "true"}),
    "ddtrace": ("ddtrace", {}),
    "ddtrace-profiling": ("ddtrace + profiler", {"DD_PROFILING_ENABLED": "true"}),
}


# ------------------------------------------------------------------------------------ collector


def _read_chunked(rfile: Any) -> None:
    while True:
        size = int(rfile.readline().split(b";")[0].strip() or b"0", 16)
        if size == 0:
            while rfile.readline() not in (b"\r\n", b"\n", b""):
                pass
            return
        rfile.read(size + 2)


class _Collector(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    counts: Dict[str, int] = {}
    lock = threading.Lock()

    def _reply(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length:
            self.rfile.read(length)
        elif self.headers.get("Transfer-Encoding", "").lower() == "chunked":
            _read_chunked(self.rfile)
        path = self.path.split("?", 1)[0]
        body = b"{}"
        with self.lock:
            if path == "/__counts":
                body = json.dumps(self.counts).encode()
                self.counts.clear()
            else:
                key = "%s %s" % (self.command, path)
                self.counts[key] = self.counts.get(key, 0) + 1
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = do_POST = do_PUT = _reply

    def log_message(self, *args: Any) -> None:
        pass


def _serve_collector(port: int, ready: Any) -> None:
    server = ThreadingHTTPServer(("127.0.0.1", port), _Collector)
    server.daemon_threads = True
    ready.set()
    server.serve_forever()


def _collector_counts(port: int) -> Dict[str, int]:
    """Requests the collector received since the last call, by method and path."""
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request("GET", "/__counts")
        counts: Dict[str, int] = json.loads(conn.getresponse().read())
        return counts
    finally:
        conn.close()


# ---------------------------------------------------------------------------------------- load


def _client(port: int, start_at: float, duration: float, offset: int) -> Tuple[List[float], int]:
    """One client process: sequential requests on a keep-alive connection until the deadline."""
    latencies: List[float] = []
    errors = 0
    conn: Optional[http.client.HTTPConnection] = None
    n = offset
    while time.time() < start_at:
        time.sleep(0.001)
    end = start_at + duration
    while time.time() < end:
        n = n % 100 + 1
        try:
            if conn is None:
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
            t0 = time.perf_counter()
            conn.request("GET", "/products/%d" % n)
            resp = conn.getresponse()
            resp.read()
            elapsed = (time.perf_counter() - t0) * 1000.0
            if resp.status == 200:
                latencies.append(elapsed)
            else:
                errors += 1
            if resp.will_close:
                conn.close()
                conn = None
        except Exception:
            errors += 1
            if conn is not None:
                conn.close()
            conn = None
    if conn is not None:
        conn.close()
    return latencies, errors


def _load(pool: Any, port: int, duration: float, concurrency: int) -> Tuple[List[float], int]:
    start_at = time.time() + 0.2
    jobs = [pool.apply_async(_client, (port, start_at, duration, i * 25)) for i in range(concurrency)]
    latencies: List[float] = []
    errors = 0
    for job in jobs:
        lat, err = job.get(duration + 60)
        latencies.extend(lat)
        errors += err
    return latencies, errors


# -------------------------------------------------------------------------------------- server


def _command(mode: str, python: str, port: int, collector: str) -> Tuple[List[str], Dict[str, str]]:
    gunicorn = [python, "-m", "gunicorn", "--workers", "1", "--worker-class", "gthread", "--threads", "4",
                "--keep-alive", "5", "--graceful-timeout", "5", "--bind", "127.0.0.1:%d" % port, "app:app"]
    env = {k: v for k, v in os.environ.items() if not k.startswith(("OPSVORN_", "DD_", "OTEL_"))}
    env.pop("PYTHONPATH", None)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env.update(MODES[mode][1])
    if mode.startswith("opsvorn"):
        env.update(PYTHONPATH=SDK_DIR, OPSVORN_ENDPOINT=collector, OPSVORN_INGEST_KEY="vgi_bench", OPSVORN_SERVICE="bench",
                   OPSVORN_ENV="bench", OPSVORN_STARTUP_LOGS="false")
        return [python, "-m", "opsvorn_sdk"] + gunicorn, env
    if mode.startswith("ddtrace"):
        env.update(DD_TRACE_AGENT_URL=collector, DD_SERVICE="bench", DD_ENV="bench", DD_TRACE_STARTUP_LOGS="false")
        return [os.path.join(os.path.dirname(python), "ddtrace-run")] + gunicorn, env
    return gunicorn, env


def _wait_ready(port: int, proc: subprocess.Popen, timeout: float) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return False
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
            conn.request("GET", "/")
            ok = conn.getresponse().status == 200
            conn.close()
            if ok:
                return True
        except OSError:
            pass
        time.sleep(0.1)
    return False


def _worker_pid(master: int) -> Optional[int]:
    out = subprocess.run(["ps", "-A", "-o", "pid=,ppid="], capture_output=True, text=True).stdout
    children = [int(pid) for pid, ppid in (line.split() for line in out.splitlines() if line.strip()) if int(ppid) == master]
    return max(children) if children else None


def _ps(pid: int, field: str) -> str:
    return subprocess.run(["ps", "-o", field + "=", "-p", str(pid)], capture_output=True, text=True).stdout.strip()


def _cpu_seconds(pid: int) -> Optional[float]:
    """User + system CPU time of a process."""
    try:
        with open("/proc/%d/stat" % pid) as f:
            fields = f.read().rsplit(")", 1)[1].split()
        return (int(fields[11]) + int(fields[12])) / os.sysconf("SC_CLK_TCK")
    except OSError:
        pass
    text = _ps(pid, "time")
    if not text:
        return None
    days, _, clock = text.rpartition("-")
    seconds = 0.0
    for part in clock.split(":"):
        seconds = seconds * 60 + float(part)
    return seconds + (int(days) * 86400 if days else 0)


def _rss_kb(pid: int) -> Optional[int]:
    text = _ps(pid, "rss")
    return int(text) if text else None


def _stop(proc: subprocess.Popen) -> None:
    if proc.poll() is None:
        proc.send_signal(signal.SIGTERM)
        try:
            proc.wait(15)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(5)


def run_mode(mode: str, args: argparse.Namespace, pool: Any, collector: str) -> Dict[str, Any]:
    cmd, env = _command(mode, args.python, args.port, collector)
    _collector_counts(args.collector_port)
    proc = subprocess.Popen(cmd, env=env, cwd=BENCH_DIR, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        if not _wait_ready(args.port, proc, 60):
            raise RuntimeError("%s: the server did not start (%s)" % (mode, " ".join(cmd)))
        _load(pool, args.port, args.warmup, args.concurrency)
        worker = _worker_pid(proc.pid)
        cpu_before = _cpu_seconds(worker) if worker else None
        latencies, errors = _load(pool, args.port, args.duration, args.concurrency)
        cpu_after = _cpu_seconds(worker) if worker else None
        rss = _rss_kb(worker) if worker else None
    finally:
        _stop(proc)
    exports = _collector_counts(args.collector_port)
    latencies.sort()
    served = len(latencies) + errors
    cpu_us = None
    if cpu_before is not None and cpu_after is not None and served:
        cpu_us = (cpu_after - cpu_before) / served * 1e6
    return {
        "rps": len(latencies) / args.duration,
        "p50": _percentile(latencies, 50),
        "p99": _percentile(latencies, 99),
        "cpu_us": cpu_us,
        "rss_mb": rss / 1024.0 if rss else None,
        "requests": len(latencies),
        "errors": errors,
        "exports": exports,
    }


def _percentile(sorted_values: List[float], p: float) -> Optional[float]:
    """Nearest-rank percentile of an ascending list."""
    if not sorted_values:
        return None
    rank = -(-len(sorted_values) * p // 100)
    return sorted_values[max(0, min(len(sorted_values), int(rank)) - 1)]


# ---------------------------------------------------------------------------------------- main


def _versions(python: str) -> Dict[str, str]:
    script = (
        "import json, platform\n"
        "from importlib import metadata\n"
        "out = {'python': platform.python_version()}\n"
        "for name in ('flask', 'gunicorn', 'ddtrace'):\n"
        "    try:\n"
        "        out[name] = metadata.version(name)\n"
        "    except metadata.PackageNotFoundError:\n"
        "        pass\n"
        "print(json.dumps(out))\n"
    )
    out = subprocess.run([python, "-c", script], capture_output=True, text=True, check=True).stdout
    versions: Dict[str, str] = json.loads(out)
    sys.path.insert(0, SDK_DIR)
    from opsvorn_sdk.version import __version__

    versions["opsvorn-sdk"] = __version__
    return versions


def _port_free(port: int) -> bool:
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def _median(values: List[Optional[float]]) -> Optional[float]:
    present = [v for v in values if v is not None]
    return statistics.median(present) if present else None


def _table(results: Dict[str, List[Dict[str, Any]]]) -> str:
    keys = ("rps", "cpu_us", "p50", "p99", "rss_mb")
    base = {k: _median([r[k] for r in results["baseline"]]) for k in keys} if "baseline" in results else {}

    def cell(mode: str, key: str, fmt: str, relative: bool) -> str:
        value = _median([r[key] for r in results[mode]])
        if value is None:
            return "n/a"
        text = fmt % value
        ref = base.get(key)
        if mode != "baseline" and ref:
            text += " (%+.0f%%)" % ((value / ref - 1) * 100) if relative else " (%+.2f)" % (value - ref)
        return text

    lines = [
        "| Mode | Requests/s | Worker CPU per request (µs) | p50 (ms) | p99 (ms) | Worker RSS (MB) |",
        "|---|---|---|---|---|---|",
    ]
    for mode in results:
        lines.append(
            "| %s | %s | %s | %s | %s | %s |"
            % (MODES[mode][0], cell(mode, "rps", "%.0f", True), cell(mode, "cpu_us", "%.0f", True),
               cell(mode, "p50", "%.2f", False), cell(mode, "p99", "%.2f", False), cell(mode, "rss_mb", "%.1f", False))
        )
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--python", default=sys.executable, help="interpreter of a venv with Flask and gunicorn (and ddtrace)")
    parser.add_argument("--modes", default=",".join(MODES), help="comma-separated: %s" % ", ".join(MODES))
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--duration", type=float, default=10.0, help="seconds measured per run")
    parser.add_argument("--warmup", type=float, default=3.0, help="seconds of load before each measured run")
    parser.add_argument("--concurrency", type=int, default=4, help="client processes")
    parser.add_argument("--port", type=int, default=14009)
    parser.add_argument("--collector-port", type=int, default=14209)
    parser.add_argument("--json", help="also write the raw results to this file")
    args = parser.parse_args()

    modes = [m.strip() for m in args.modes.split(",") if m.strip()]
    unknown = [m for m in modes if m not in MODES]
    if unknown:
        parser.error("unknown mode(s): %s" % ", ".join(unknown))
    versions = _versions(args.python)
    if "ddtrace" not in versions:
        skipped = [m for m in modes if m.startswith("ddtrace")]
        if skipped:
            print("ddtrace is not installed in that venv: skipping %s" % ", ".join(skipped), file=sys.stderr)
        modes = [m for m in modes if not m.startswith("ddtrace")]
    for port in (args.port, args.collector_port):
        if not _port_free(port):
            print("port %d is in use" % port, file=sys.stderr)
            return 1

    ctx = multiprocessing.get_context("spawn")
    ready = ctx.Event()
    collector = ctx.Process(target=_serve_collector, args=(args.collector_port, ready), daemon=True)
    collector.start()
    ready.wait(10)
    load_before = os.getloadavg() if hasattr(os, "getloadavg") else None
    results: Dict[str, List[Dict[str, Any]]] = {m: [] for m in modes}
    try:
        with ctx.Pool(args.concurrency) as pool:
            for round_no in range(args.rounds):
                shift = round_no % len(modes)
                for mode in modes[shift:] + modes[:shift]:
                    r = run_mode(mode, args, pool, "http://127.0.0.1:%d" % args.collector_port)
                    results[mode].append(r)
                    print(
                        "round %d %-18s %6.0f req/s  cpu %s us/req  p50 %6.2f ms  p99 %6.2f ms  rss %s MB  errors %d"
                        % (round_no + 1, mode, r["rps"], "%.0f" % r["cpu_us"] if r["cpu_us"] else "?", r["p50"] or 0,
                           r["p99"] or 0, "%.1f" % r["rss_mb"] if r["rss_mb"] else "?", r["errors"]),
                        flush=True,
                    )
                    if r["exports"]:
                        print("        exports: %s" % ", ".join("%s x%d" % kv for kv in sorted(r["exports"].items())), flush=True)
    finally:
        collector.terminate()
        collector.join(5)
    load_after = os.getloadavg() if hasattr(os, "getloadavg") else None

    print()
    print(
        "Python %s, Flask %s, gunicorn %s, opsvorn-sdk %s%s; %s, %d CPUs; load average %s -> %s"
        % (versions.get("python"), versions.get("flask"), versions.get("gunicorn"), versions.get("opsvorn-sdk"),
           ", ddtrace %s" % versions["ddtrace"] if "ddtrace" in versions else "", platform.platform(terse=True),
           os.cpu_count() or 0, "%.1f" % load_before[0] if load_before else "?", "%.1f" % load_after[0] if load_after else "?")
    )
    print("%d client processes, %.0f s per run, median of %d rounds" % (args.concurrency, args.duration, args.rounds))
    print()
    print(_table(results))
    if args.json:
        with open(args.json, "w") as f:
            json.dump({"versions": versions, "args": vars(args), "results": results}, f, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
