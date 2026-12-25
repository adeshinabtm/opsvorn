import gc
import os
import time
import unittest

from tests import support
from opsvorn_sdk import metrics, runtime


def by_name(collected, name):
    return [m for m in collected if m["name"] == name]


def point_attrs(point):
    return support.attributes(point.get("attributes"))


class CustomMetricsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.collector = support.sdk()

    def setUp(self):
        support.flush()
        self.collector.clear()

    def test_dogstatsd_style_calls_are_exported(self):
        for _ in range(3):
            metrics.increment("orders.placed", tags={"plan": "pro"})
        metrics.increment("orders.placed", 2, tags=["plan:free"])
        metrics.decrement("orders.placed", tags={"plan": "free"})
        metrics.count("refunds.amount", 2.5)
        metrics.gauge("queue.depth", 3, tags="queue:emails")
        metrics.gauge("queue.depth", 7, tags="queue:emails")
        for v in (1, 2, 3, 4, 100):
            metrics.histogram("cart.items", v)
        metrics.timing("checkout.latency", 12.5)
        with metrics.timed("db.query", tags={"table": "orders"}):
            time.sleep(0.01)

        @metrics.timed()
        def reprice():
            return 7

        self.assertEqual(reprice(), 7)
        collected = support.flush().metrics()

        placed = by_name(collected, "orders.placed")[0]
        self.assertEqual(placed["kind"], "sum")
        self.assertEqual(placed["scope"], "opsvorn_sdk.metrics")
        self.assertEqual(placed["data"]["aggregationTemporality"], 1)
        values = {point_attrs(p)["plan"]: int(p["asInt"]) for p in placed["data"]["dataPoints"]}
        self.assertEqual(values, {"pro": 3, "free": 1})
        self.assertEqual(by_name(collected, "refunds.amount")[0]["data"]["dataPoints"][0]["asDouble"], 2.5)

        depth = by_name(collected, "queue.depth")[0]
        self.assertEqual(depth["kind"], "gauge")
        self.assertEqual(depth["data"]["dataPoints"][0]["asDouble"], 7.0)
        self.assertEqual(point_attrs(depth["data"]["dataPoints"][0]), {"queue": "emails"})

        items = by_name(collected, "cart.items")[0]
        self.assertEqual(items["kind"], "exponentialHistogram")
        p = items["data"]["dataPoints"][0]
        self.assertEqual((int(p["count"]), p["sum"], p["min"], p["max"]), (5, 110.0, 1.0, 100.0))
        self.assertEqual(sum(int(c) for c in p["positive"]["bucketCounts"]), 5)
        self.assertEqual(by_name(collected, "checkout.latency")[0]["unit"], "ms")
        query = by_name(collected, "db.query")[0]
        self.assertGreaterEqual(query["data"]["dataPoints"][0]["min"], 9.0)
        self.assertEqual(point_attrs(query["data"]["dataPoints"][0]), {"table": "orders"})
        self.assertEqual(len(by_name(collected, "%s.CustomMetricsTest.test_dogstatsd_style_calls_are_exported.<locals>.reprice" % __name__)), 1)

        self.collector.clear()
        self.assertEqual([m for m in support.flush().metrics() if not m["name"].startswith("opsvorn.sdk.")], [], "an interval's values are exported once")

    def test_metrics_carry_the_resource(self):
        metrics.increment("pings")
        collected = support.flush().metrics()
        self.assertEqual(by_name(collected, "pings")[0]["resource"]["service.name"], "sdk-tests")
        self.assertEqual(by_name(collected, "pings")[0]["resource"]["service.version"], "1.2.3")

    def test_tags_are_normalized(self):
        self.assertEqual(metrics.normalize_tags({"b": 2, "a": "x"}), (("a", "x"), ("b", "2")))
        self.assertEqual(metrics.normalize_tags(["env:prod", "canary", "url:http://x"]), (("canary", ""), ("env", "prod"), ("url", "http://x")))
        self.assertEqual(metrics.normalize_tags("a:1, b:2"), (("a", "1"), ("b", "2")))
        self.assertEqual(metrics.normalize_tags(None), ())

    def test_series_limit(self):
        registry = metrics.Registry(max_series=3)
        for i in range(5):
            registry.count("hits", 1, {"n": i})
        registry.count("hits", 1, {"n": 0})
        self.assertEqual(registry.dropped, 2)
        (scope, out), = registry.collect()
        self.assertEqual(len(out[0]["sum"]["dataPoints"]), 3)
        self.assertEqual(registry.collect(), [])

    def test_bad_values_are_ignored(self):
        registry = metrics.Registry()
        registry.gauge("temp", float("nan"), None)
        registry.count("", 1, None)
        registry.hist("lat", float("inf"), None)
        (scope, out), = registry.collect()
        self.assertEqual(int(out[0]["exponentialHistogram"]["dataPoints"][0]["count"]), 0)

    def test_calls_before_init_are_no_ops(self):
        code = "from opsvorn_sdk import metrics\nmetrics.increment('x')\nmetrics.histogram('y', 1)\nwith metrics.timed('z'):\n    pass\nprint('ok')"
        result = support.run_python(["-c", code])
        self.assertEqual((result.returncode, result.stdout.strip(), result.stderr), (0, "ok", ""))


class ExpHistogramTest(unittest.TestCase):
    def test_values_land_in_their_buckets(self):
        h = metrics.ExpHistogram()
        values = [0.001, 0.5, 1, 1.5, 2, 3, 10, 99.9, 100, 1000, 12345.6]
        for v in values:
            h.record(v)
        h.record(0)
        h.record(-4)
        p = h.point(0, 1, [])
        base = 2 ** (2 ** -p["scale"])
        counts = [int(c) for c in p["positive"]["bucketCounts"]]
        self.assertEqual(sum(counts), len(values))
        offset = p["positive"]["offset"]
        for v in values:
            holders = [i for i, c in enumerate(counts) if c and base ** (offset + i) * (1 - 1e-12) < v <= base ** (offset + i + 1) * (1 + 1e-12)]
            self.assertTrue(holders, v)
        self.assertEqual(int(p["zeroCount"]), 1)
        self.assertEqual(sum(int(c) for c in p["negative"]["bucketCounts"]), 1)
        self.assertEqual((int(p["count"]), p["min"], p["max"]), (len(values) + 2, -4.0, 12345.6))

    def test_wide_ranges_downscale(self):
        h = metrics.ExpHistogram()
        for v in (1e-6, 1e-3, 1, 1e3, 1e6, 1e9):
            h.record(v)
        p = h.point(0, 1, [])
        self.assertLess(p["scale"], metrics.START_SCALE)
        self.assertLessEqual(len(p["positive"]["bucketCounts"]), metrics.MAX_BUCKETS)
        self.assertEqual(sum(int(c) for c in p["positive"]["bucketCounts"]), 6)


class RuntimeMetricsTest(unittest.TestCase):
    def test_shapes_and_names(self):
        collector = runtime.RuntimeCollector()
        collector.install_gc_callback()
        self.addCleanup(collector.uninstall)
        garbage = [[i] for i in range(10000)]
        del garbage
        gc.collect()
        time.sleep(0.5)
        (scope, out), = collector.collect()
        self.assertEqual(scope, runtime.SCOPE)
        names = [m["name"] for m in out]
        self.assertLessEqual(set(names), set(runtime.metric_names()))
        for name in ("cpu.time.user", "cpu.time.sys", "cpu.percent", "mem.rss", "thread_count", "gc.count.gen0", "gc.collections.gen2", "gc.pause.time", "gc.pause.max", "gc.pause.duration"):
            self.assertIn(runtime.PREFIX + name, names)
        if os.name == "posix":
            self.assertIn(runtime.PREFIX + "cpu.ctx_switch.voluntary", names)
            self.assertIn(runtime.PREFIX + "open_file_descriptors", names)
        metric = {m["name"]: m for m in out}

        def point(name):
            m = metric[runtime.PREFIX + name]
            kind = next(k for k in ("gauge", "sum", "exponentialHistogram") if k in m)
            return m, m[kind]["dataPoints"][0]

        m, p = point("mem.rss")
        self.assertEqual(m["unit"], "By")
        self.assertGreater(int(p["asInt"]), 10 * 1024 * 1024)
        self.assertEqual(point_attrs(p), {"process.pid": os.getpid()})
        _, p = point("thread_count")
        self.assertGreaterEqual(int(p["asInt"]), 1)
        m, p = point("gc.collections.gen2")
        self.assertEqual((m["sum"]["aggregationTemporality"], m["sum"]["isMonotonic"]), (1, True))
        self.assertGreaterEqual(int(p["asInt"]), 1)
        m, p = point("gc.pause.duration")
        self.assertEqual(m["unit"], "ms")
        self.assertGreaterEqual(int(p["count"]), 1)
        _, p = point("cpu.percent")
        self.assertGreaterEqual(p["asDouble"], 0.0)

        (scope, again), = collector.collect()
        gen2 = [m for m in again if m["name"] == runtime.PREFIX + "gc.collections.gen2"][0]
        self.assertEqual(gen2["sum"]["dataPoints"][0]["asInt"], "0", "collections are per-interval deltas")
        self.assertNotIn(runtime.PREFIX + "cpu.percent", [m["name"] for m in again], "too short an interval for a CPU percentage")


if __name__ == "__main__":
    unittest.main()
