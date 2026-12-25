import io
import json
import socket
import sqlite3
import threading
import time
import unittest
import urllib.error
import urllib.request
from wsgiref.simple_server import WSGIRequestHandler, make_server

from tests import support
from opsvorn_sdk import SpanKind, StatusCode, context, tracer
from opsvorn_sdk.integrations import web

LAZY_PROBE = r"""
import json, sys
watched = ("sqlite3", "urllib.request", "asyncio", "concurrent.futures", "wsgiref.handlers", "http.server",
           "urllib3", "requests", "httpx", "redis", "psycopg", "psycopg2", "flask", "django", "starlette",
           "fastapi", "uvicorn", "gunicorn")
before = sorted(m for m in watched if m in sys.modules)
import sqlite3
from opsvorn_sdk import integrations
states = {h["module"]: h["state"] for h in integrations.status()}
conn = sqlite3.connect(":memory:")
print(json.dumps({"before": before, "sqlite3": states["sqlite3"], "flask": states["flask.app"],
                  "traced": bool(getattr(type(conn), "_opsvorn_traced", False))}))
"""


def wait_for(spans, predicate, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = [s for s in list(spans) if predicate(s)]
        if found:
            return found
        time.sleep(0.01)
    raise AssertionError("no matching span in %r" % [s.name for s in spans])


def closed_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class LazyImportTest(unittest.TestCase):
    def run_probe(self, **env):
        collector = support.Collector()
        self.addCleanup(collector.close)
        base = {"OPSVORN_ENDPOINT": collector.url, "OPSVORN_STARTUP_LOGS": "false", "OPSVORN_REMOTE_SAMPLING": "false"}
        base.update(env)
        proc = support.run_python(["-c", LAZY_PROBE], env=base, launcher=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return json.loads(proc.stdout)

    def test_libraries_are_patched_when_the_app_imports_them(self):
        self.assertEqual(self.run_probe(), {"before": [], "sqlite3": "patched", "flask": "waiting", "traced": True})

    def test_an_integration_can_be_turned_off(self):
        self.assertEqual(
            self.run_probe(OPSVORN_INSTRUMENTATIONS="-sqlite3"),
            {"before": [], "sqlite3": "disabled", "flask": "waiting", "traced": False},
        )


class Sqlite3Test(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.sdk()

    def test_one_span_per_statement(self):
        with support.captured_spans() as spans:
            with tracer.start_as_current_span("report") as parent:
                conn = sqlite3.connect(":memory:")
                conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL)")
                conn.executemany("INSERT INTO orders (total) VALUES (?)", [(9.5,), (12.0,)])
                cur = conn.cursor()
                cur.execute("SELECT total FROM orders WHERE total > ?", (10,))
                rows = cur.fetchall()
                with self.assertRaises(sqlite3.OperationalError):
                    conn.execute("SELECT * FROM refunds")
                conn.close()
        self.assertEqual(rows, [(12.0,)])
        db = [s for s in spans if s.attributes.get("db.system") == "sqlite"]
        self.assertEqual(
            [s.attributes["db.statement"] for s in db],
            [
                "CREATE TABLE orders (id INTEGER PRIMARY KEY, total REAL)",
                "INSERT INTO orders (total) VALUES (?)",
                "SELECT total FROM orders WHERE total > ?",
                "SELECT * FROM refunds",
            ],
        )
        self.assertEqual([s.attributes.get("db.name") for s in db], [":memory:"] * 4)
        self.assertTrue(all(s.kind == SpanKind.CLIENT and s.parent_span_id == parent.span_id for s in db))
        self.assertEqual([s.name.split()[0] for s in db], ["CREATE", "INSERT", "SELECT", "SELECT"])
        failed = db[-1]
        self.assertEqual(failed.status_code, StatusCode.ERROR)
        self.assertEqual(failed.events[0][2]["exception.type"], "sqlite3.OperationalError")
        self.assertEqual([s.status_code for s in db[:-1]], [StatusCode.UNSET] * 3)

    def test_no_spans_without_tracing(self):
        with support.captured_spans(rate=0.0) as spans:
            conn = sqlite3.connect(":memory:")
            conn.execute("SELECT 1").fetchall()
            conn.close()
        self.assertEqual(spans, [])


class HttpClientTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.sdk()
        cls.target = support.Collector()  # any local HTTP server will do: POST -> 200, GET -> 404

    @classmethod
    def tearDownClass(cls):
        cls.target.close()

    def setUp(self):
        self.target.clear()

    def test_client_span_and_propagation(self):
        request = urllib.request.Request(self.target.url + "/v1/orders?token=secret", data=b"{}", method="POST")
        with support.captured_spans() as spans:
            with tracer.start_as_current_span("checkout") as parent:
                body = urllib.request.urlopen(request, timeout=10).read()
        self.assertEqual(body, b"{}")
        client = [s for s in spans if s.kind == SpanKind.CLIENT]
        self.assertEqual(len(client), 1)
        span = client[0]
        self.assertEqual(span.name, "POST")
        self.assertEqual((span.trace_id, span.parent_span_id), (parent.trace_id, parent.span_id))
        self.assertEqual(span.attributes["url.full"], self.target.url + "/v1/orders")
        self.assertEqual(span.attributes["http.request.method"], "POST")
        self.assertEqual(span.attributes["http.response.status_code"], 200)
        self.assertEqual((span.attributes["server.address"], span.attributes["server.port"]), ("127.0.0.1", self.target.port))
        self.assertEqual(span.status_code, StatusCode.UNSET)
        sent = self.target.requests[-1].headers
        self.assertEqual(sent["traceparent"], "00-%032x-%016x-01" % (span.trace_id, span.span_id))

    def test_error_status_and_connection_failures(self):
        with support.captured_spans() as spans:
            with self.assertRaises(urllib.error.HTTPError):
                urllib.request.urlopen(self.target.url + "/missing", timeout=10)
            with self.assertRaises(urllib.error.URLError):
                urllib.request.urlopen("http://127.0.0.1:%d/down" % closed_port(), timeout=10)
        not_found, refused = [s for s in spans if s.kind == SpanKind.CLIENT]
        self.assertEqual((not_found.attributes["http.response.status_code"], not_found.status_code), (404, StatusCode.ERROR))
        self.assertEqual(refused.status_code, StatusCode.ERROR)
        self.assertNotIn("http.response.status_code", refused.attributes)
        self.assertEqual(refused.events[0][2]["exception.type"], "ConnectionRefusedError")

    def test_sdk_exports_are_not_traced(self):
        collector = support.flush()  # whatever earlier tests left behind goes out first
        collector.clear()
        with tracer.start_as_current_span("only-span"):
            pass
        support.flush()
        names = [s["name"] for s in collector.spans()]
        self.assertEqual(names, ["only-span"])


class WsgirefServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.sdk()

        def app(environ, start_response):
            if environ["PATH_INFO"] == "/boom":
                order = {"id": 7, "items": 3}
                raise RuntimeError("cannot price order %d" % order["id"])
            body = json.dumps({"traceparent": environ.get("HTTP_TRACEPARENT")}).encode()
            start_response("200 OK", [("Content-Type", "application/json"), ("Content-Length", str(len(body)))])
            return [body]

        class QuietHandler(WSGIRequestHandler):
            def log_message(self, *args):
                pass

            def get_stderr(self):
                return io.StringIO()

        cls.server = make_server("127.0.0.1", 0, app, handler_class=QuietHandler)
        cls.url = "http://127.0.0.1:%d" % cls.server.server_port
        threading.Thread(target=cls.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_server_span_continues_the_callers_trace(self):
        with support.captured_spans() as spans:
            with tracer.start_as_current_span("frontend"):
                seen = json.loads(urllib.request.urlopen(self.url + "/hello?lang=en", timeout=10).read())
            server = wait_for(spans, lambda s: s.kind == SpanKind.SERVER)[0]
        client = next(s for s in spans if s.kind == SpanKind.CLIENT)
        self.assertEqual(seen["traceparent"], "00-%032x-%016x-01" % (client.trace_id, client.span_id))
        self.assertEqual((server.trace_id, server.parent_span_id), (client.trace_id, client.span_id))
        self.assertEqual(server.name, "GET")
        attrs = server.attributes
        self.assertEqual((attrs["url.path"], attrs["url.query"], attrs["http.response.status_code"]), ("/hello", "lang=?", 200))
        self.assertEqual((attrs["component"], attrs["client.address"], attrs["server.port"]), ("wsgi", "127.0.0.1", self.server.server_port))
        self.assertEqual(server.status_code, StatusCode.UNSET)

    def test_unhandled_app_errors(self):
        with support.captured_spans() as spans:
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                urllib.request.urlopen(self.url + "/boom", timeout=10)
            server = wait_for(spans, lambda s: s.kind == SpanKind.SERVER)[0]
        self.assertEqual(ctx.exception.code, 500)
        client = next(s for s in spans if s.kind == SpanKind.CLIENT)
        self.assertIsNone(client.parent_span_id, "a client call outside any span starts a trace")
        self.assertEqual(server.parent_span_id, client.span_id)
        self.assertEqual((server.status_code, server.attributes["http.response.status_code"]), (StatusCode.ERROR, 500))
        name, _ts, attrs = server.events[0]
        self.assertEqual((name, attrs["exception.type"], attrs["exception.message"]), ("exception", "RuntimeError", "cannot price order 7"))
        frames = json.loads(attrs["opsvorn.exception.frames"])
        self.assertEqual(frames[-1]["function"].split(".")[-1], "app")
        self.assertEqual(frames[-1]["locals"]["order"], "{'id': 7, 'items': 3}")


class WsgiMiddlewareTest(unittest.TestCase):
    """The request span is current only while app code runs (the app call, body chunks, close)."""

    @classmethod
    def setUpClass(cls):
        support.sdk()

    def test_a_body_the_server_never_closes_does_not_leak_the_span(self):
        seen = []

        def app(environ, start_response):
            seen.append(context.get_current())
            start_response("200 OK", [("Content-Type", "text/plain")])

            def chunks():
                for chunk in (b"a", b"b"):
                    seen.append(context.get_current())
                    yield chunk

            return chunks()

        environ = {"REQUEST_METHOD": "GET", "PATH_INFO": "/stream", "SERVER_NAME": "shop", "SERVER_PORT": "80", "wsgi.url_scheme": "http"}
        with support.captured_spans() as spans:
            body = web.OpsvornMiddleware(app)(environ, lambda status, headers, exc_info=None: None)
            self.assertIsNone(context.get_current(), "the server owns the thread between app calls")
            self.assertEqual(list(body), [b"a", b"b"])  # exhausted but never closed, like some test clients
            self.assertIsNone(context.get_current())
            with tracer.start_as_current_span("next-job") as job:
                pass
        (server,) = [s for s in spans if s.kind == SpanKind.SERVER]
        self.assertEqual(seen, [server] * 3)
        self.assertIsNotNone(server.end_time, "an exhausted body ends the request span")
        self.assertIsNone(job.parent_span_id)
        self.assertNotEqual(job.trace_id, server.trace_id)

if __name__ == "__main__":
    unittest.main()
