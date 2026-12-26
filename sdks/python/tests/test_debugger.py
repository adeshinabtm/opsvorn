"""The live debugger: reading values without running the application, finding lines, limits, the wire."""

from __future__ import annotations

import collections
import dataclasses
import datetime
import decimal
import enum
import gc
import importlib.util
import itertools
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List
from unittest import mock

from tests import support

from opsvorn_sdk import debugger, frames, probe_values
from opsvorn_sdk.config import DEFAULT_REDACT
from opsvorn_sdk.probe_values import Hidden, ProbeError, Recorder

FIXTURES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
if FIXTURES not in sys.path:
    sys.path.insert(0, FIXTURES)

import debugged  # noqa: E402

with open(debugged.__file__, encoding="utf-8") as f:
    _TEXT = f.read().splitlines()

_ids = itertools.count(1)


def mark(name: str) -> int:
    return next(n for n, text in enumerate(_TEXT, 1) if text.endswith("# mark: " + name))


def setUpModule() -> None:
    # Other tests leave the repository as the place that paths start from.
    root = mock.patch.object(frames, "_root", support.SDK_ROOT + os.sep)
    root.start()
    unittest.addModuleCleanup(root.stop)
    debugger._shown.clear()


def probe(line: Any, *message: Any, **more: Any) -> Dict[str, Any]:
    return {
        "id": "p%d" % next(_ids),
        "revision": 1,
        "kind": "metric" if "metric" in more else "log",
        "file": "fixtures/debugged.py",
        "line": mark(line) if isinstance(line, str) else line,
        "message": list(message),
        "expiresAt": (time.time() + 600) * 1000,
        **more,
    }


def var(name: str, *path: Any) -> List[Any]:
    out: List[Any] = ["var", name]
    for p in path:
        out = ["get", out, p] if isinstance(p, str) else ["at", out, ["lit", p]]
    return out


def order(coupon: Any = None) -> Any:
    return debugged.Order(7, [("tea", 10), ("cup", 20)], coupon)


# ---------------------------------------------------------------------------------------------- values


class Loud:
    """Says so when any of its methods run."""

    calls: List[str] = []

    def __init__(self) -> None:
        self.__dict__["kept"] = 1

    def _called(name: str) -> Any:  # type: ignore[misc]
        def method(self: Any, *_: Any) -> Any:
            Loud.calls.append(name)
            return 0

        return method

    __len__ = _called("len")
    __bool__ = _called("bool")
    __eq__ = _called("eq")
    __hash__ = _called("hash")  # type: ignore[assignment]
    __repr__ = _called("repr")
    __str__ = _called("str")
    __iter__ = _called("iter")
    __getitem__ = _called("getitem")
    __contains__ = _called("contains")
    __getattr__ = _called("getattr")
    __lt__ = _called("lt")
    lazy = property(_called("property"))


class Color(enum.Enum):
    RED = "red"


@dataclasses.dataclass
class Point:
    x: int
    api_key: str


class Slotted:
    __slots__ = ("a", "b")

    def __init__(self) -> None:
        self.a = 1


def recorded(v: Any, hidden: Hidden = Hidden()) -> Dict[str, Any]:
    out = Recorder(hidden).named("v", v, 3)
    json.dumps(out, ensure_ascii=False)
    return out


def evaluated(ast: List[Any], hidden: Hidden = Hidden(), **names: Any) -> Any:
    def read(name: str) -> Any:
        if name not in names:
            raise ProbeError("there is no variable “%s” in this line" % name)
        return names[name]

    return probe_values.evaluate(ast, read, hidden)


class ValuesTest(unittest.TestCase):
    def test_plain_values(self) -> None:
        self.assertEqual(recorded(5)["value"], "5")
        self.assertEqual(recorded(None)["value"], "None")
        self.assertEqual(recorded("tea")["value"], "tea")
        self.assertEqual(recorded(decimal.Decimal("9.90"))["value"], "9.90")
        self.assertIn("2026-01-02", recorded(datetime.date(2026, 1, 2))["value"])
        self.assertIn("RED", recorded(Color.RED)["value"])
        long = recorded("x" * 9000)
        self.assertLessEqual(len(long["value"]), 501)
        self.assertEqual(long["size"], 9000)

    def test_containers(self) -> None:
        items = recorded(list(range(200)))
        self.assertEqual((len(items["items"]), items["size"]), (50, 200))
        self.assertEqual(recorded({"a": 1})["type"], "dict")
        self.assertIn("deque", recorded(collections.deque([1]))["type"])
        circle: List[Any] = []
        circle.append(circle)
        recorded(circle)
        deep: Dict[str, Any] = {}
        for _ in range(500):
            deep = {"next": deep}
        self.assertLess(len(json.dumps(recorded(deep))), 1000)

    def test_objects(self) -> None:
        self.assertEqual(set(recorded(Point(1, "k-1"))["fields"]), {"x", "api_key"})
        self.assertEqual(recorded(Slotted())["fields"]["a"]["value"], "1")
        connection = sqlite3.connect(":memory:")
        self.addCleanup(connection.close)
        connection.row_factory = sqlite3.Row
        row = connection.execute("select 5 as id, 'x' as password").fetchone()
        self.assertEqual(evaluated(var("row", "id"), row=row), 5)
        self.assertNotIn("'x'", json.dumps(recorded(row)))

    def test_nothing_of_the_application_runs(self) -> None:
        Loud.calls.clear()
        loud = Loud()
        out = recorded({"key": [loud]})
        self.assertIn("kept", json.dumps(out))
        for ast in (var("v", "lazy"), var("v", "missing"), ["len", var("v")], ["<", var("v"), ["lit", 1]]):
            with self.assertRaises(ProbeError):
                evaluated(ast, v=loud)
        self.assertFalse(evaluated(["==", var("v"), ["lit", 0]], v=loud))
        self.assertIsNone(evaluated(["at", var("v"), ["lit", 0]], v=loud))
        probe_values.true(loud)
        probe_values.display(loud, Hidden())
        self.assertEqual(Loud.calls, [])
        with self.assertRaisesRegex(ProbeError, "property"):
            evaluated(var("c", "discount"), c=debugged.Coupon("TEA"))

    def test_secrets(self) -> None:
        for name in ("password", "apiKey", "api_key", "Authorization", "card_number", "client-secret"):
            text = json.dumps(recorded({name: "hunter2"}), ensure_ascii=False)
            self.assertNotIn("hunter2", text, name)
        # Pairs of headers, a login in an address and credentials in text.
        self.assertNotIn("hunter2", json.dumps(recorded([("Cookie", "hunter2")])))
        self.assertNotIn("hunter2", json.dumps(recorded([b"authorization", b"hunter2"])))
        self.assertNotIn("hunter2", json.dumps(recorded("postgres://app:hunter2@db/orders")))
        self.assertNotIn("hunter2", json.dumps(recorded("send Bearer hunter2-hunter2")))
        self.assertNotIn("Ada", json.dumps(recorded({"fullName": "Ada"}, Hidden(frozenset({"fullname"})))))
        self.assertNotIn("Ada", json.dumps(recorded({"patient": "Ada"}, Hidden(pattern="patient"))))
        self.assertEqual(recorded({"token_count": 5})["fields"]["token_count"]["value"], "5")
        shown = probe_values.display(evaluated(var("user", "password"), user={"password": "hunter2"}), Hidden())
        self.assertNotIn("hunter2", shown)
        for index in (1, -1):
            pair = evaluated(["at", var("header"), ["lit", index]], header=("Cookie", "hunter2"))
            self.assertIs(pair, probe_values.REDACTED)
        self.assertEqual(evaluated(["at", var("header"), ["lit", 1]], header=("Accept", "text/html")), "text/html")

    def test_expressions(self) -> None:
        lit = lambda v: ["lit", v]  # noqa: E731
        for ast, expected in (
            (["+", lit("a"), lit("b")], "ab"),
            (["*", lit(3), var("n")], 12),
            (["-", ["neg", lit(1)], lit(1)], -2),
            (["&&", lit(0), var("missing")], False),
            (["||", lit(1), var("missing")], True),
            (["!", lit("")], True),
            ([">=", var("n"), lit(4)], True),
            (["==", var("n"), lit(4)], True),
            (["!=", var("nothing"), lit(None)], False),
            (["len", var("names")], 2),
            (["contains", var("names"), lit("tea")], True),
            (["startsWith", ["at", var("names"), lit(0)], lit("t")], True),
            (["at", var("order"), lit("id")], 7),
            # What isn't there is None, and None is neither above nor below anything.
            (var("order", "coupon", "code"), None),
            (["at", var("names"), lit(9)], None),
            (["<", var("order", "coupon"), lit(1)], False),
        ):
            self.assertEqual(probe_values.plain(evaluated(ast, n=4, nothing=None, names=["tea", "cup"], order={"id": 7})), expected, ast)
        for ast in (["-", lit("a"), lit(1)], ["contains", lit(5), lit(1)], var("names")):
            with self.assertRaises(ProbeError, msg=ast):
                evaluated(ast)


# ----------------------------------------------------------------------------------------------- lines


class Engine(unittest.TestCase):
    config: Dict[str, Any] = {}

    def setUp(self) -> None:
        why = debugger.unsupported()
        if why:
            self.skipTest(why)
        self.d = debugger.Debugger(
            SimpleNamespace(
                endpoint="http://127.0.0.1:9", service="shop", env="test", version=None, hostname="", export_timeout=1.0,
                shutdown_timeout=1.0, redact=DEFAULT_REDACT, debugger_redacted_names=[],
            ),
            {},
        )
        self.addCleanup(self.d._uninstall)

    def install(self, *probes: Dict[str, Any]) -> List[Dict[str, Any]]:
        self.d._apply(list(probes))
        self.d._tend(time.monotonic())
        return self.statuses()

    def statuses(self) -> List[Dict[str, Any]]:
        return [p.status() for p in self.d.points.values()]

    def messages(self) -> List[str]:
        out = [r["message"] for r in self.d.records]
        self.d.records.clear()
        return out


class LinesTest(Engine):
    def test_where_a_point_goes(self) -> None:
        for asked, goes in (
            ("total", "total"),
            ("call", "call"),
            ("def", "first"),
            ("comment", "return"),
            ("decorator", "square"),
            ("twice", "twice"),
            ("lambda", "lambda"),
            ("inner def", "inner"),
            ("finally", "finally"),
        ):
            status = self.install(probe(asked))[0]
            self.assertEqual((status["state"], status.get("line")), ("installed", mark(goes)), asked)
        self.assertEqual(status["file"], "tests/fixtures/debugged.py")
        self.assertIn({"line": mark("finally"), "text": _TEXT[mark("finally") - 1]}, status["source"])
        # Between two functions: the next one.
        self.assertEqual(self.install(probe(mark("def") - 1))[0]["line"], mark("first"))

    def test_lines_without_a_point(self) -> None:
        status = self.install(probe("module"))[0]
        self.assertEqual(status["state"], "error")
        self.assertIn("only once, when the file is loaded", status["message"])
        status = self.install(probe(9999))[0]
        self.assertIn("has no code in line 9999", status["message"])

    def test_paths(self) -> None:
        for path in ("debugged.py", "fixtures/debugged.py", "./tests/fixtures/debugged.py", debugged.__file__, "fixtures\\debugged.py"):
            self.assertEqual(self.install(probe("total", file=path))[0]["state"], "installed", path)
        self.assertEqual(self.install(probe("total", file="other/debugged.py"))[0]["state"], "waiting")
        self.assertEqual(self.install(probe("total", file="bugged.py"))[0]["state"], "waiting")

    def test_code_that_is_loaded_later(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            for part in ("one", "two"):
                os.makedirs(os.path.join(folder, part))
                with open(os.path.join(folder, part, "later_%s.py" % part), "w", encoding="utf-8") as f:
                    f.write("def hello(n):\n    return n\n")
                with open(os.path.join(folder, part, "same.py"), "w", encoding="utf-8") as f:
                    f.write("def hello(n):\n    return n\n")
            point = probe(2, var("n"), file="later_one.py")
            self.assertEqual(self.install(point)[0]["state"], "waiting")
            module = load(os.path.join(folder, "one", "later_one.py"), "later_one")
            self.d._tend(time.monotonic())
            self.assertEqual(self.statuses()[0]["state"], "installed")
            module.hello(5)
            self.assertEqual(self.messages(), ["5"])

            # The module is loaded again: its new function has the point, too.
            module = load(os.path.join(folder, "one", "later_one.py"), "later_one_again")
            self.d._searched -= 60
            self.d._tend(time.monotonic())
            module.hello(6)
            self.assertEqual(self.messages(), ["6"])

            same = [load(os.path.join(folder, part, "same.py"), "same_" + part) for part in ("one", "two")]
            status = self.install(probe(2, file="same.py"))[0]
            self.assertEqual(status["state"], "error")
            self.assertIn("2 files are called same.py", status["message"])
            self.assertEqual(self.install(probe(2, var("n"), file="two/same.py"))[0]["state"], "installed")
            same[0].hello(1)
            same[1].hello(2)
            self.assertEqual(self.messages(), ["2"])

    def test_code_that_is_frozen(self) -> None:
        gc.freeze()
        try:
            self.assertEqual(self.install(probe("total"))[0]["state"], "installed")
        finally:
            gc.unfreeze()


def load(path: str, name: str) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


# ---------------------------------------------------------------------------------------------- points


class PointsTest(Engine):
    def test_message(self) -> None:
        self.install(probe("return", "order ", var("order", "id"), " of ", var("user"), ": ", var("total"), ", ", var("coupon")))
        self.assertEqual(debugged.checkout(order()), "7 30")
        self.assertEqual(self.messages(), ["order 7 of rita: 30, ‹?›"])
        status = self.statuses()[0]
        self.assertEqual((status["state"], status["hits"], status["dropped"]), ("error", 1, 0))
        self.assertEqual(status["message"], "there is no variable “coupon” in this line")

    def test_variables_and_stack(self) -> None:
        coupon = debugged.Coupon("TEA")
        self.install(probe("return", "hi", capture=True))
        debugged.checkout(order(coupon))
        record = self.d.records[0]
        self.assertEqual(list(record["variables"]), ["order", "user", "password", "total", "label"])
        self.assertEqual(record["variables"]["order"]["fields"]["coupon"]["fields"]["code"]["value"], "TEA")
        self.assertEqual(coupon.looked_at, 0)
        text = json.dumps(record)
        self.assertNotIn("hunter2", text)
        self.assertNotIn("4111", text)
        self.assertEqual(record["stack"][0], {"function": "checkout", "file": "tests/fixtures/debugged.py", "line": mark("return")})
        self.assertIn("test_variables_and_stack", record["stack"][1]["function"])
        self.assertAlmostEqual(record["at"], time.time() * 1000, delta=5000)
        # Variables at most once in a second.
        debugged.checkout(order())
        self.assertNotIn("variables", self.d.records[1])

    def test_condition(self) -> None:
        self.install(probe("return", var("order", "id"), condition=["==", ["len", var("order", "items")], ["lit", 1]]))
        debugged.checkout(order())
        self.assertEqual((self.messages(), self.statuses()[0]["hits"]), ([], 0))
        debugged.checkout(debugged.Order(8, [("tea", 1)]))
        self.assertEqual((self.messages(), self.statuses()[0]["hits"]), (["8"], 1))
        # A condition that fails says so until it works again.
        self.install(probe("return", "x", condition=[">", ["-", var("user"), ["lit", 1]], ["lit", 1]]))
        debugged.checkout(order(), "rita")
        self.assertEqual((self.statuses()[0]["state"], self.messages()), ("error", []))
        debugged.checkout(order(), 5)
        self.assertEqual((self.statuses()[0]["state"], self.messages()), ("installed", ["x"]))
        self.install(probe("return", "x", condition=["==", var("password"), ["lit", "hunter2"]]))
        debugged.checkout(order())
        self.assertEqual(self.messages(), [])
        self.assertIn("hidden value", self.statuses()[0]["message"])

    def test_metric(self) -> None:
        def metric(value: Any) -> Dict[str, Any]:
            return probe("return", metric={"name": "shop.total", "type": "distribution", "value": value})

        for value, expected, state in (
            (None, [("distribution", "shop.total", 1)], "installed"),
            (["*", var("total"), ["lit", 2]], [("distribution", "shop.total", 60)], "installed"),
            (var("order", "coupon"), [], "installed"),
            (var("user"), [], "error"),
            (var("password"), [], "error"),
        ):
            self.install(metric(value))
            debugged.checkout(order())
            self.assertEqual((list(self.d.numbers), self.statuses()[0]["state"]), (expected, state), value)
            self.d.numbers.clear()

    def test_a_statement_counts_once(self) -> None:
        def hits(line: str, run: Any) -> int:
            self.install(probe(line))
            run()
            return self.statuses()[0]["hits"]

        self.assertEqual(hits("call", lambda: debugged.checkout(order())), 1)
        self.assertEqual(hits("add", lambda: debugged.checkout(order())), 2)
        self.assertEqual(hits("while", lambda: debugged.spin(5)), 6)
        self.assertEqual(hits("spin", lambda: debugged.spin(5)), 5)
        self.assertEqual(hits("finally", lambda: (debugged.careful(1), debugged.careful(2))), 2)
        self.assertEqual(hits("twice", lambda: [debugged.twice(n) for n in range(3)]), 3)
        self.assertEqual(hits("lambda", lambda: debugged.double(2)), 1)
        self.assertEqual(hits("yield", lambda: list(debugged.steps(4))), 4)
        self.assertEqual(hits("inner", lambda: debugged.outer(4)), 1)

    def test_several_points_on_a_line(self) -> None:
        a, b, c = probe("total", "a"), probe("total", "b", var("total")), probe("add", "c")
        self.install(a, b, c)
        order().total()
        self.assertEqual(self.messages(), ["c", "c", "a", "b30"])
        self.install(b)
        order().total()
        self.assertEqual(self.messages(), ["b30"])
        self.install({**b, "revision": 2, "message": ["new"]})
        order().total()
        self.assertEqual(self.messages(), ["new"])

    def test_nothing_is_left_behind(self) -> None:
        code = debugged.Order.total.__code__
        self.install(probe("total", "a"))
        tool = self.d.tool
        self.assertNotEqual(sys.monitoring.get_local_events(tool, code), 0)  # type: ignore[attr-defined]
        self.install()
        self.assertEqual(sys.monitoring.get_local_events(tool, code), 0)  # type: ignore[attr-defined]
        self.assertEqual((self.d.spots, self.statuses()), ({}, []))
        self.install(probe("total", "a", expiresAt=(time.time() + 0.05) * 1000))
        time.sleep(0.06)
        self.d._tend(time.monotonic())
        order().total()
        self.assertEqual((self.messages(), self.statuses()), ([], []))
        self.d._uninstall()
        self.assertIsNone(sys.monitoring.get_tool(tool))  # type: ignore[attr-defined]

    def test_busy_lines_rest(self) -> None:
        self.install(probe("spin", var("n")))
        debugged.spin(5000)
        status = self.statuses()[0]
        self.assertEqual((status["state"], status["hits"], status["dropped"]), ("sampled", debugger.MAX_RUNS, 250))
        self.assertEqual(self.messages(), [str(n) for n in range(debugger.MAX_MESSAGES)])
        point = next(iter(self.d.points.values()))
        point.until -= 1
        point.window -= 1
        self.d._tend(time.monotonic())
        debugged.spin(5000)
        self.assertEqual((point.hits, point.rest), (2 * debugger.MAX_RUNS, 2.0))
        point.until -= 2
        point.window -= 2
        self.d._tend(time.monotonic())
        debugged.spin(3)
        point.window -= 1
        debugged.spin(1)
        self.assertEqual(self.statuses()[0]["state"], "installed")

    def test_variables_of_the_application_stay_as_they_are(self) -> None:
        self.install(probe("snapshot", var("m"), capture=True))
        before, m = debugged.snapshot(1)
        self.assertEqual((before, m, self.messages()), ({"n": 1}, 2, ["2"]))

    def test_exceptions(self) -> None:
        self.install(probe("return", var("total")))
        with mock.patch.object(probe_values, "display", debugged.interrupt), self.assertRaises(TimeoutError):
            debugged.checkout(order())
        with mock.patch.object(probe_values, "display", side_effect=OSError("strange")):
            debugged.checkout(order())
        self.assertIn("OSError: strange", self.statuses()[0]["message"])
        debugged.checkout(order())
        self.assertEqual((self.messages(), self.statuses()[0]["state"]), (["30"], "installed"))


# --------------------------------------------------------------------------------------- whole process


class ProcessTest(unittest.TestCase):
    def setUp(self) -> None:
        self.collector = support.Collector()
        self.addCleanup(self.collector.close)

    def run_app(self, *args: str) -> "subprocess.Popen[str]":
        env = {
            "OPSVORN_ENDPOINT": self.collector.url, "OPSVORN_INGEST_KEY": "k", "OPSVORN_SERVICE": "shop", "OPSVORN_ENV": "test",
            "OPSVORN_DEBUGGER": "1", "OPSVORN_REMOTE_SAMPLING": "0",
        }
        process = subprocess.Popen(
            [sys.executable, "-m", "opsvorn_sdk", sys.executable, os.path.join(FIXTURES, "debugged_main.py"), *args],
            env=support.child_env(env), cwd=support.SDK_ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.addCleanup(process.stdout.close)  # type: ignore[union-attr]
        self.addCleanup(process.wait)
        self.addCleanup(process.kill)
        return process

    def statuses(self) -> List[Dict[str, Any]]:
        return [{**p, "instance": r.body["instance"]} for r in self.collector.posts("/v1/debugger/status") for p in r.body["probes"]]

    def snapshots(self) -> List[Dict[str, Any]]:
        return [{**s, "instance": r.body["instance"]} for r in self.collector.posts("/v1/debugger/snapshots") for s in r.body["snapshots"]]

    def test_a_running_process(self) -> None:
        log = probe("return", "order ", var("order", "id"), capture=True)
        number = probe("return", metric={"name": "shop.total", "type": "count", "value": var("total")})
        self.collector.probes = [log, number]
        process = self.run_app("6")
        if debugger.unsupported():
            self.assertTrue(self.collector.wait(self.statuses, 20))
            status = self.statuses()[0]
            self.assertEqual(status["state"], "error")
            self.assertIn("Python 3.12 or newer; this process runs Python %d.%d." % sys.version_info[:2], status["message"])
            return
        self.assertTrue(self.collector.wait(lambda: len(self.snapshots()) > 10, 20))
        request = self.collector.posts("/v1/debugger/snapshots")[0]
        self.assertEqual({k: request.body[k] for k in ("service", "env", "language")}, {"service": "shop", "env": "test", "language": "python"})
        self.assertRegex(request.body["instance"], r"^%d-[0-9a-f]{8}$" % process.pid)
        first = self.snapshots()[0]
        self.assertRegex(first["message"], "^order [0-9]+$")
        self.assertEqual(first["variables"]["total"]["value"], "30")
        output, _ = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 0, output)
        self.assertEqual({s["state"] for s in self.statuses() if s["id"] == log["id"]} - {"waiting"}, {"installed"})
        asked = [r for r in self.collector.requests if r.path == "/v1/debugger/probes"]
        self.assertIn("service=shop&language=python&env=test", asked[0].query)
        self.assertIn("if-none-match", asked[-1].headers)
        self.assertIn("shop.total", json.dumps([r.body for r in self.collector.requests if r.method == "POST"]))

    @unittest.skipIf(debugger.unsupported() is not None or not hasattr(os, "fork"), "needs Python 3.12 and fork")
    def test_a_forked_process(self) -> None:
        self.collector.probes = [probe("return", "order ", var("order", "id"))]
        process = self.run_app("8", "fork")
        self.assertTrue(self.collector.wait(lambda: len({s["instance"] for s in self.snapshots()}) == 2, 20))
        output, _ = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 0, output)


if __name__ == "__main__":
    unittest.main()
