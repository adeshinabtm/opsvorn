"""Framework integrations through each framework's own test client (skipped when not installed)."""

import json
import logging
import os
import re
import signal
import socket
import subprocess
import sys
import threading
import time
import unittest
import urllib.request
import warnings

from tests import support
from opsvorn_sdk import SpanKind, StatusCode

HERE = os.path.abspath(__file__)


def def_line(name):
    with open(HERE) as f:
        return next(i for i, line in enumerate(f, 1) if line.lstrip().startswith(("def %s(" % name, "async def %s(" % name)))


def quiet(name):
    """The framework's error logs still reach Opsvorn, without printing to the test output."""
    logger = logging.getLogger(name)
    for handler in list(logger.handlers):
        logger.removeHandler(handler)
    logger.addHandler(logging.NullHandler())
    logger.propagate = False


def server_spans(spans, count=1, timeout=5.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = [s for s in list(spans) if s.kind == SpanKind.SERVER]
        if len(found) >= count:
            return found
        time.sleep(0.01)
    raise AssertionError("expected %d server spans, got %r" % (count, [s.name for s in spans]))


class FrameworkCase(unittest.TestCase):
    component = ""

    @classmethod
    def setUpClass(cls):
        support.sdk()

    def request(self, path):
        raise NotImplementedError

    def traced(self, path):
        with support.captured_spans() as spans:
            response = self.request(path)
            (span,) = server_spans(spans)
        return response, span

    def assert_route(self, span, route, view, status=200):
        self.assertEqual(span.name, "GET " + route)
        attrs = span.attributes
        self.assertEqual((attrs["http.route"], attrs["http.response.status_code"], attrs["component"]), (route, status, self.component))
        self.assertTrue(attrs["code.function"].endswith(view), attrs["code.function"])
        self.assertEqual(attrs["code.line.number"], def_line(view))
        self.assertEqual(os.path.realpath(attrs["code.file.path"]), os.path.realpath(HERE))
        self.assertTrue(attrs["opsvorn.code.path"].endswith("tests/test_frameworks.py"), attrs["opsvorn.code.path"])

    def assert_failed(self, span, exc_type, local):
        self.assertEqual((span.status_code, span.attributes["http.response.status_code"]), (StatusCode.ERROR, 500))
        exceptions = [attrs for name, _ts, attrs in span.events if name == "exception"]
        self.assertEqual([e["exception.type"] for e in exceptions], [exc_type])
        frames = json.loads(exceptions[0]["opsvorn.exception.frames"])
        self.assertIn(local, frames[-1].get("locals", {}), frames[-1])

    def assert_not_found(self, span, status):
        self.assertEqual((span.name, span.attributes["http.response.status_code"], span.status_code), ("GET", status, StatusCode.UNSET))
        self.assertNotIn("http.route", span.attributes)


@unittest.skipUnless(support.module_available("flask"), "flask is not installed")
class FlaskTest(FrameworkCase):
    component = "flask"

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        import flask

        app = flask.Flask("shop")

        @app.route("/items/<int:item_id>")
        def show_item(item_id):
            return {"id": item_id}

        @app.route("/basket")
        def basket_total():
            basket = ["apple"]
            return {"last": basket[3]}

        app.logger  # created on first use, with Flask's default handler
        quiet(app.logger.name)
        cls.client = app.test_client()

    def request(self, path):
        return self.client.get(path, buffered=True)  # buffered: the client closes the body

    def test_route(self):
        response, span = self.traced("/items/3")
        self.assertEqual(response.get_json(), {"id": 3})
        self.assert_route(span, "/items/<int:item_id>", "show_item")

    def test_error(self):
        response, span = self.traced("/basket")
        self.assertEqual(response.status_code, 500)
        self.assert_failed(span, "IndexError", "basket")

    def test_not_found(self):
        response, span = self.traced("/nope")
        self.assert_not_found(span, 404)


@unittest.skipUnless(support.module_available("django"), "django is not installed")
class DjangoTest(FrameworkCase):
    component = "django"

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        import django
        from django.conf import settings
        from django.http import JsonResponse
        from django.urls import path, re_path

        def order_detail(request, order_id):
            return JsonResponse({"id": order_id})

        def legacy_order(request, code, fmt=None):
            return JsonResponse({"code": code, "format": fmt})

        def refund(request):
            ledger = {"balance": 0}
            return JsonResponse({"ratio": 10 / ledger["balance"]})

        class Urls:
            urlpatterns = [
                path("orders/<int:order_id>/", order_detail),
                re_path(r"^legacy/(?P<code>[a-z]+)(?:\.(?P<fmt>json|xml))?/?$", legacy_order),
                path("refund/", refund),
            ]

        if not settings.configured:
            settings.configure(
                DEBUG=False,
                ALLOWED_HOSTS=["*"],
                SECRET_KEY="opsvorn-tests",
                ROOT_URLCONF=Urls,
                MIDDLEWARE=[],
                INSTALLED_APPS=[],
                DATABASES={},
                LOGGING_CONFIG=None,
            )
            django.setup()
        from django.test import Client

        quiet("django")
        cls.client = Client(raise_request_exception=False)

    def request(self, path):
        return self.client.get(path)

    def test_route(self):
        response, span = self.traced("/orders/5/")
        self.assertEqual(response.json(), {"id": 5})
        self.assert_route(span, "/orders/<int:order_id>/", "order_detail")

    def test_regex_route_reads_as_a_template(self):
        response, span = self.traced("/legacy/abc.json")
        self.assertEqual(response.json(), {"code": "abc", "format": "json"})
        self.assert_route(span, "/legacy/<code>.<fmt>/", "legacy_order")

    def test_error(self):
        response, span = self.traced("/refund/")
        self.assertEqual(response.status_code, 500)
        self.assert_failed(span, "ZeroDivisionError", "ledger")

    def test_not_found(self):
        response, span = self.traced("/nope/")
        self.assert_not_found(span, 404)


class DjangoRegexRouteTest(unittest.TestCase):
    """Needs no Django: ``resolver_match.route`` is a plain string."""

    def test_regex_routes_become_path_templates(self):
        from types import SimpleNamespace

        from opsvorn_sdk.integrations.django import _route

        cases = {
            r"^users/$": "/users/",
            r"^users/(?P<pk>[^/.]+)\.(?P<format>[a-z0-9]+)/?$": "/users/<pk>.<format>/",
            r"^articles/(\d{4})/([0-9]{2})/$": "/articles/<var>/<var>/",
            r"^blog/(?:page-(?P<page>\d+)/)?$": "/blog/page-<page>/",
            r"^(?:json|xml)/(?P<path>.*)\Z": "/<var>/<path>",
            r"^about/(?!admin)[a-z]+\d+/$": "/about/<var>/",
            r"api/(?P<version>v[12])/orders/<int:pk>/": "/api/<version>/orders/<int:pk>/",
            r"^robots.txt$": "/robots.txt",
            "orders/<int:pk>/": "/orders/<int:pk>/",
            "c++/": "/c++/",
        }
        for pattern, template in cases.items():
            self.assertEqual(_route(SimpleNamespace(route=pattern)), template, pattern)


@unittest.skipUnless(support.module_available("starlette") and support.module_available("httpx"), "starlette/httpx are not installed")
class StarletteTest(FrameworkCase):
    component = "starlette"

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        from starlette.applications import Starlette
        from starlette.responses import JSONResponse
        from starlette.routing import Mount, Route

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")  # starlette's notice about the httpx-based test client
            from starlette.testclient import TestClient

        async def item(request):
            return JSONResponse({"id": request.path_params["item_id"]})

        async def restock(request):
            stock = {"apples": 0}
            return JSONResponse({"ratio": 1 / stock["apples"]})

        app = Starlette(routes=[Mount("/api", routes=[Route("/items/{item_id:int}", item), Route("/restock", restock)])])
        cls.client = TestClient(app, raise_server_exceptions=False)

    def request(self, path):
        return self.client.get(path)

    def test_route(self):
        response, span = self.traced("/api/items/9")
        self.assertEqual(response.json(), {"id": 9})
        self.assert_route(span, "/api/items/{item_id:int}", "item")

    def test_error(self):
        response, span = self.traced("/api/restock")
        self.assertEqual(response.status_code, 500)
        self.assert_failed(span, "ZeroDivisionError", "stock")

    def test_not_found(self):
        response, span = self.traced("/nope")
        self.assert_not_found(span, 404)


@unittest.skipUnless(support.module_available("fastapi") and support.module_available("httpx"), "fastapi/httpx are not installed")
class FastAPITest(FrameworkCase):
    component = "fastapi"

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        from fastapi import FastAPI

        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            from fastapi.testclient import TestClient

        app = FastAPI()

        @app.get("/users/{user_id}")
        def get_user(user_id: int):
            return {"id": user_id}

        @app.get("/quota")
        async def quota():
            limits = {"daily": 0}
            return {"per_hour": 24 / limits["daily"]}

        cls.client = TestClient(app, raise_server_exceptions=False)

    def request(self, path):
        return self.client.get(path)

    def test_route(self):
        response, span = self.traced("/users/12")
        self.assertEqual(response.json(), {"id": 12})
        self.assert_route(span, "/users/{user_id}", "get_user")

    def test_error(self):
        response, span = self.traced("/quota")
        self.assertEqual(response.status_code, 500)
        self.assert_failed(span, "ZeroDivisionError", "limits")

    def test_not_found(self):
        response, span = self.traced("/nope")
        self.assert_not_found(span, 404)


@unittest.skipUnless(support.module_available("gunicorn"), "gunicorn is not installed")
class GunicornTest(unittest.TestCase):
    """A real gunicorn server under opsvorn-run (forked worker, server span, access log)."""

    def start(self, collector):
        env = support.child_env(
            {
                "OPSVORN_ENDPOINT": collector.url,
                "OPSVORN_INGEST_KEY": "test-key",
                "OPSVORN_SERVICE": "gunicorn-app",
                "OPSVORN_FLUSH_INTERVAL": "0.2",
                "OPSVORN_REMOTE_SAMPLING": "false",
                "OPSVORN_RUNTIME_METRICS": "false",
                "OPSVORN_STARTUP_LOGS": "false",
            }
        )
        cmd = [sys.executable, "-m", "opsvorn_sdk", sys.executable, "-m", "gunicorn", "--bind", "127.0.0.1:0", "--workers", "1"]
        cmd += ["--access-logfile", "-", "tests.fixtures.wsgi_app:app"]
        proc = subprocess.Popen(cmd, env=env, cwd=support.SDK_ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.stop, proc)
        found = {}
        ready = threading.Event()

        def read_errors():
            for line in proc.stderr:
                match = re.search(r"Listening at: (http://\S+)", line)
                if match:
                    found["url"] = match.group(1)
                    ready.set()
            ready.set()

        self.reader = threading.Thread(target=read_errors, daemon=True)
        self.reader.start()
        self.assertTrue(ready.wait(30) and "url" in found, "gunicorn did not start")
        return found["url"]

    def stop(self, proc):
        proc.terminate()
        try:
            proc.wait(20)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        self.reader.join(5)
        proc.stderr.close()

    def test_request_span_and_access_log(self):
        collector = support.Collector()
        self.addCleanup(collector.close)
        url = self.start(collector)
        with urllib.request.urlopen(url + "/quote?sku=9", timeout=20) as response:
            self.assertEqual(response.read(), b"priced")

        def access_log():
            return [r for r in collector.logs() if r["attributes"].get("logger.name") == "gunicorn.access"]

        self.assertTrue(collector.wait(lambda: collector.spans() and access_log(), timeout=20), "nothing exported")
        (server,) = [s for s in collector.spans() if s["kind"] == SpanKind.SERVER]
        self.assertEqual((server["name"], server["attributes"]["url.path"], server["attributes"]["component"]), ("GET", "/quote", "wsgi"))
        self.assertEqual(server["resource"]["service.name"], "gunicorn-app")
        (app_log,) = [r for r in collector.logs() if r["attributes"].get("logger.name") == "shop"]
        self.assertEqual((app_log["body"], app_log["trace_id"], app_log["span_id"]), ("pricing /quote", server["trace_id"], server["span_id"]))
        (line,) = access_log()
        self.assertIn('"GET /quote?sku=9 HTTP/1.1" 200', line["body"])
        self.assertEqual(line["trace_id"], server["trace_id"], "the access log line joins the request's trace")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@unittest.skipIf(os.name == "nt", "opsvorn-run execs the command on POSIX only")
class ReloaderTest(unittest.TestCase):
    """Development servers with a reloader, under opsvorn-run: the parent process only restarts the
    server process, so once the reloader starts the SDK stops there and only the server process
    keeps reporting runtime metrics."""

    def start(self, collector, args):
        env = support.child_env(
            {
                "OPSVORN_ENDPOINT": collector.url,
                "OPSVORN_INGEST_KEY": "test-key",
                "OPSVORN_SERVICE": "reloading-app",
                "OPSVORN_FLUSH_INTERVAL": "0.2",
                "OPSVORN_METRICS_INTERVAL": "0.2",
                "OPSVORN_REMOTE_SAMPLING": "false",
                "OPSVORN_STARTUP_LOGS": "false",
                "OPSVORN_DEBUG": "true",
            }
        )
        port = free_port()
        cmd = [sys.executable, "-m", "opsvorn_sdk", sys.executable] + [a.replace("PORT", str(port)) for a in args]
        proc = subprocess.Popen(cmd, env=env, cwd=support.SDK_ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, start_new_session=True)
        self.stderr = []

        def read_errors():
            for line in proc.stderr:
                self.stderr.append(line)

        self.reader = threading.Thread(target=read_errors, daemon=True)
        self.reader.start()
        self.addCleanup(self.stop, proc)
        url = "http://127.0.0.1:%d/hello/" % port
        deadline = time.monotonic() + 60
        while True:
            try:
                with urllib.request.urlopen(url, timeout=20) as response:
                    self.assertEqual(response.read(), b"hello")
                return proc
            except OSError:
                if proc.poll() is not None or time.monotonic() > deadline:
                    self.fail("the server did not start:\n" + "".join(self.stderr[-30:]))
                time.sleep(0.2)

    def stop(self, proc):
        for sig, wait in ((signal.SIGTERM, 20), (signal.SIGKILL, 10)):
            try:
                os.killpg(proc.pid, sig)
            except OSError:
                pass
            try:
                proc.wait(wait)
                break
            except subprocess.TimeoutExpired:
                continue
        self.reader.join(5)
        proc.stderr.close()

    def assert_parent_stands_down(self, args):
        collector = support.Collector()
        self.addCleanup(collector.close)
        proc = self.start(collector, args)
        parent = proc.pid  # opsvorn-run execs the command

        def reports():
            counts = {}
            for metric in collector.metrics():
                if metric["name"] == "runtime.python.thread_count":
                    for point in metric["data"]["dataPoints"]:
                        pid = support.attributes(point.get("attributes")).get("process.pid")
                        counts[pid] = counts.get(pid, 0) + 1
            return counts

        def served():
            return any(s["kind"] == SpanKind.SERVER for s in collector.spans()) and set(reports()) - {parent}

        self.assertTrue(collector.wait(served, timeout=30), "no request span or runtime metrics from the server process")
        before = reports()
        workers = set(before) - {parent}
        self.assertTrue(
            collector.wait(lambda: sum(reports().get(pid, 0) for pid in workers) >= sum(before[pid] for pid in workers) + 3, timeout=30),
            "the server process stopped reporting runtime metrics",
        )
        self.assertEqual(reports().get(parent, 0), before.get(parent, 0), "the reloader's parent process still reports runtime metrics")
        stood_down = [line for line in self.stderr if "the SDK stops in this process" in line]
        self.assertEqual(len(stood_down), 1, stood_down)
        self.assertIn("(pid %d)" % parent, stood_down[0])

    @unittest.skipUnless(support.module_available("django"), "django is not installed")
    def test_django_runserver(self):
        self.assert_parent_stands_down(["tests/fixtures/reloading_app.py", "PORT"])

    @unittest.skipUnless(support.module_available("flask"), "flask is not installed")
    def test_flask_run_debug(self):
        self.assert_parent_stands_down(["-m", "flask", "--app", "tests.fixtures.reloading_app:flask_app", "run", "--debug", "--host", "127.0.0.1", "--port", "PORT"])

    @unittest.skipUnless(support.module_available("uvicorn"), "uvicorn is not installed")
    def test_uvicorn_reload(self):
        self.assert_parent_stands_down(["-m", "uvicorn", "--reload", "--host", "127.0.0.1", "--port", "PORT", "tests.fixtures.reloading_app:app"])


if __name__ == "__main__":
    unittest.main()
