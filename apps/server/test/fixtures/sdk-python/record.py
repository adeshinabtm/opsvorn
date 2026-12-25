"""Records what opsvorn_sdk sends for the two example services, for test/sdk-python.test.ts.

    python3 apps/server/test/fixtures/sdk-python/record.py

Runs sdks/python/examples/pricing.py and checkout.py under the launcher against a local capture
server, makes one good and one failing checkout request, and writes every export request (path,
headers and decoded JSON body, in arrival order) to exports.json next to this file. Paths, host
names, ports and pids are replaced with stable stand-ins; the test shifts timestamps to now.
"""

import gzip
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import sysconfig
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
SDK_DIR = os.path.abspath(os.path.join(HERE, "..", "..", "..", "..", "..", "sdks", "python"))
EXAMPLES = os.path.join(SDK_DIR, "examples")
OUT = os.path.join(HERE, "exports.json")
METRIC_EXPORTS_PER_SERVICE = 2

exports = []
lock = threading.Lock()


class Capture(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if self.headers.get("Content-Encoding") == "gzip":
            body = gzip.decompress(body)
        with lock:
            exports.append({
                "path": self.path,
                "headers": {k.lower(): self.headers[k] for k in ("Content-Type", "User-Agent") if self.headers.get(k)},
                "body": json.loads(body),
            })
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def do_GET(self):  # the remote sampling poll: no rules
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args):
        pass


def start(script, env):
    clean = {k: v for k, v in os.environ.items() if not re.match(r"^(OPSVORN_|OTEL_|DD_|PYTHON)", k)}
    proc = subprocess.Popen(
        [sys.executable, "-m", "opsvorn_sdk", sys.executable, os.path.join("examples", script)],
        cwd=SDK_DIR,
        env=dict(clean, PYTHONPATH=SDK_DIR, PYTHONDONTWRITEBYTECODE="1", PYTHONUNBUFFERED="1", HOST="127.0.0.1", PORT="0", **env),
        stdout=subprocess.PIPE,
        text=True,
    )
    for line in proc.stdout:
        m = re.search(r"listening on http://127\.0\.0\.1:(\d+)", line)
        if m:
            return proc, int(m.group(1))
    raise SystemExit("%s did not start" % script)


def resources(signal, service):
    for e in exports:
        for r in e["body"].get("resource" + signal, []):
            if any(a["key"] == "service.name" and a["value"].get("stringValue") == service for a in r["resource"]["attributes"]):
                yield r


def ready(traces):
    with lock:
        servers = [s for svc in ("checkout", "pricing") for r in resources("Spans", svc) for ss in r["scopeSpans"] for s in ss["spans"] if s["kind"] == 2]
        return all(sum(1 for s in servers if s["traceId"] == t) == n for t, n in traces.items()) and all(
            any(resources("Logs", svc)) and any("runtime.python.thread_count" in json.dumps(r) for r in resources("Metrics", svc))
            for svc in ("checkout", "pricing")
        )


def anonymize(value, replace, ints):
    if isinstance(value, str):
        for old, new in replace:
            value = value.replace(old, new)
        return value
    if isinstance(value, list):
        return [anonymize(v, replace, ints) for v in value]
    if isinstance(value, dict):
        if set(value) == {"key", "value"} and value["key"] in ints and "intValue" in value["value"]:
            raw = str(value["value"]["intValue"])
            return {"key": value["key"], "value": {"intValue": ints[value["key"]].get(raw, raw)}}
        return {k: anonymize(v, replace, ints) for k, v in value.items()}
    return value


def main():
    capture = ThreadingHTTPServer(("127.0.0.1", 0), Capture)
    threading.Thread(target=capture.serve_forever, daemon=True).start()
    common = {
        "OPSVORN_ENDPOINT": "http://127.0.0.1:%d" % capture.server_address[1],
        "OPSVORN_INGEST_KEY": "vgi_fixture",
        "OPSVORN_ENV": "prod",
        "OPSVORN_VERSION": "2.4.1",
        "OPSVORN_FLUSH_INTERVAL": "0.3",
        "OPSVORN_METRICS_INTERVAL": "1",
        "OPSVORN_STARTUP_LOGS": "false",
        "OPSVORN_APP_ROOT": EXAMPLES,
        "OPSVORN_GIT_REPOSITORY_URL": "https://github.com/acme/shop",
        "OPSVORN_GIT_COMMIT_SHA": "4f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39",
    }
    pricing, pricing_port = start("pricing.py", dict(common, OPSVORN_SERVICE="pricing"))
    checkout, checkout_port = start("checkout.py", dict(
        common, OPSVORN_SERVICE="checkout", CHECKOUT_FRAMEWORK="wsgi", PRICING_URL="http://127.0.0.1:%d" % pricing_port,
    ))
    try:
        traces = {}
        # checkout's server span plus one pricing request per cart item (the empty cart fails on the first)
        for path, servers in (("/checkout/c-100?coupon=WELCOME5", 3), ("/checkout/c-empty?coupon=BULK2000", 2)):
            trace_id = secrets.token_hex(16)
            traces[trace_id] = servers
            req = urllib.request.Request("http://127.0.0.1:%d%s" % (checkout_port, path), headers={"traceparent": "00-%s-%s-01" % (trace_id, secrets.token_hex(8))})
            try:
                urllib.request.urlopen(req, timeout=10).read()
            except urllib.error.HTTPError as err:
                err.read()
        deadline = time.time() + 30
        while not ready(traces):
            if time.time() > deadline:
                raise SystemExit("timed out waiting for the exports")
            time.sleep(0.2)
    finally:
        for proc in (checkout, pricing):
            proc.terminate()
        for proc in (checkout, pricing):
            proc.wait(10)
            proc.stdout.close()
        capture.shutdown()

    stdlib = sysconfig.get_paths()["stdlib"]
    version = "python%d.%d" % sys.version_info[:2]
    host = socket.gethostname()
    replace = [
        (EXAMPLES, "/srv/app"),
        (os.path.join(SDK_DIR, "opsvorn_sdk"), "/srv/venv/lib/%s/site-packages/opsvorn_sdk" % version),
        (stdlib, "/usr/local/lib/%s" % version),
        (sys.executable, "/usr/local/bin/python3"),
        (os.path.expanduser("~"), "/home/app"),
        ("127.0.0.1:%d" % checkout_port, "127.0.0.1:8000"),
        ("127.0.0.1:%d" % pricing_port, "127.0.0.1:8001"),
        (host, "web-1"),
    ]
    ports = {str(checkout_port): "8000", str(pricing_port): "8001"}
    pids = {}
    for e in exports:
        for m in re.finditer(r'"process\.pid", "value": \{"intValue": "?(\d+)', json.dumps(e["body"])):
            pids.setdefault(m.group(1), str(1001 + len(pids)))
    ints = {"server.port": ports, "process.pid": pids}

    kept, metric_exports = [], {}
    for e in exports:
        if e["path"] == "/v1/metrics":
            services = {a["value"]["stringValue"] for r in e["body"]["resourceMetrics"] for a in r["resource"]["attributes"] if a["key"] == "service.name"}
            if all(metric_exports.get(s, 0) >= METRIC_EXPORTS_PER_SERVICE for s in services):
                continue
            for s in services:
                metric_exports[s] = metric_exports.get(s, 0) + 1
        kept.append(anonymize(e, replace, ints))
    text = json.dumps(kept, indent=1, ensure_ascii=False)
    leaks = [old for old, _ in replace[:5] if old in text] + [s for s in (host, os.path.expanduser("~")) if s in text]
    if leaks:
        raise SystemExit("not anonymized: %s" % leaks)
    with open(OUT, "w") as f:
        f.write(text + "\n")
    print("wrote %d exports (%d bytes) to %s" % (len(kept), len(text), OUT))


if __name__ == "__main__":
    main()
