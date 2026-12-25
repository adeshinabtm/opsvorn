"""Wall-clock profiler: the pprof encoding, span labels on samples and the upload to ``/ingest``."""

import asyncio
import gzip
import os
import sys
import textwrap
import threading
import time
import unittest
from types import SimpleNamespace
from typing import Any, Dict, List, Tuple
from unittest import mock
from urllib.parse import parse_qs

from tests import support
from opsvorn_sdk import context, profiler, tracer

# ------------------------------------------------------------------------- a small pprof reader


def _varint(buf: bytes, i: int) -> Tuple[int, int]:
    n = shift = 0
    while True:
        b = buf[i]
        i += 1
        n |= (b & 0x7F) << shift
        shift += 7
        if b < 0x80:
            return n, i


def fields(buf: bytes) -> List[Tuple[int, Any]]:
    """One protobuf message as (field number, int or bytes) pairs."""
    out: List[Tuple[int, Any]] = []
    i = 0
    while i < len(buf):
        key, i = _varint(buf, i)
        field, wire = key >> 3, key & 7
        if wire == 0:
            v, i = _varint(buf, i)
        elif wire == 2:
            n, i = _varint(buf, i)
            v, i = buf[i : i + n], i + n
        else:
            raise AssertionError("unexpected wire type %d" % wire)
        out.append((field, v))
    return out


def _one(msg: Any, field: int, default: Any = 0) -> Any:
    items = fields(msg) if isinstance(msg, (bytes, bytearray)) else msg
    for f, v in items:
        if f == field:
            return v
    return default


def _packed(buf: bytes) -> List[int]:
    out, i = [], 0
    while i < len(buf):
        n, i = _varint(buf, i)
        out.append(n)
    return out


def decode(raw: bytes) -> Dict[str, Any]:
    """The parts of a (gzipped) pprof ``Profile`` the tests check, with strings and stacks resolved."""
    top = fields(gzip.decompress(raw) if raw[:2] == b"\x1f\x8b" else raw)
    strings = [v.decode("utf-8") for f, v in top if f == 6]

    def value_type(msg: bytes) -> Tuple[str, str]:
        return strings[_one(msg, 1)], strings[_one(msg, 2)]

    functions = {}
    for f, v in top:
        if f == 5:
            functions[_one(v, 1)] = {
                "name": strings[_one(v, 2)],
                "system_name": strings[_one(v, 3)],
                "filename": strings[_one(v, 4)],
                "start_line": _one(v, 5),
            }
    locations = {}
    for f, v in top:
        if f == 4:
            line = _one(v, 4, b"")
            locations[_one(v, 1)] = dict(functions[_one(line, 1)], line=_one(line, 2))
    samples = []
    for f, v in top:
        if f != 2:
            continue
        sample: Dict[str, Any] = {"stack": [], "values": [], "labels": {}}
        for g, w in fields(v):
            if g == 1:
                sample["stack"] = [locations[i] for i in _packed(w)]
            elif g == 2:
                sample["values"] = _packed(w)
            elif g == 3:
                text = _one(w, 2)
                sample["labels"][strings[_one(w, 1)]] = strings[text] if text else _one(w, 3)
        samples.append(sample)
    return {
        "sample_types": [value_type(v) for f, v in top if f == 1],
        "samples": samples,
        "time_nanos": _one(top, 9),
        "duration_nanos": _one(top, 10),
        "period_type": value_type(_one(top, 11, b"")),
        "period": _one(top, 12),
        "default_sample_type": strings[_one(top, 14)],
    }


def names(sample: Dict[str, Any]) -> List[str]:
    return [frame["system_name"] for frame in sample["stack"]]


def by_function(samples: List[Dict[str, Any]], function: str) -> List[Dict[str, Any]]:
    """Samples whose stack contains ``function``."""
    return [s for s in samples if function in names(s)]


# ------------------------------------------------------------------------------------- tests


class EncodeTest(unittest.TestCase):
    def test_profile_layout_labels_and_frames(self):
        def leaf():
            pass

        def outer():
            pass

        span_id = 0xF123456789ABCDEF  # above 2**63: labels are unsigned 64-bit numbers
        counts = {
            ((1, 2), 7, "worker-1", span_id, 0x1234): [3, 30_000_000],
            ((1, 2, 3), 8, "thread-8", 0, 0): [1, 9_000_000],
        }
        raw = profiler.encode(
            [(leaf.__code__, 10), (outer.__code__, 20), (None, 0)],
            counts,
            {0x1234: "GET /orders/<int:pk>"},
            1_000,
            61_000,
        )
        p = decode(raw)
        self.assertEqual(p["sample_types"], [("samples", "count"), ("wall", "nanoseconds")])
        self.assertEqual(p["default_sample_type"], "wall")
        self.assertEqual(p["period_type"], ("wall", "nanoseconds"))
        self.assertEqual(p["period"], 10_000_000)
        self.assertEqual((p["time_nanos"], p["duration_nanos"]), (1_000, 60_000))

        labelled, plain = p["samples"]
        self.assertEqual(labelled["values"], [3, 30_000_000])
        self.assertEqual(
            labelled["labels"],
            {"thread id": 7, "thread name": "worker-1", "span id": span_id, "local root span id": 0x1234, "trace endpoint": "GET /orders/<int:pk>"},
        )
        leaf_frame, outer_frame = labelled["stack"]
        qualified = sys.version_info >= (3, 11)
        self.assertEqual(leaf_frame["name"], leaf.__code__.co_qualname if qualified else "leaf")
        self.assertEqual(leaf_frame["system_name"], "leaf")
        self.assertEqual(leaf_frame["filename"], __file__.replace(".pyc", ".py"))
        self.assertEqual(leaf_frame["start_line"], leaf.__code__.co_firstlineno)
        self.assertEqual((leaf_frame["line"], outer_frame["line"]), (10, 20))
        self.assertEqual(outer_frame["system_name"], "outer")

        self.assertEqual(plain["values"], [1, 9_000_000])
        self.assertEqual(plain["labels"], {"thread id": 8, "thread name": "thread-8"})
        self.assertEqual(plain["stack"][-1]["name"], "[truncated]")

    def test_profile_name_cleans_label_values(self):
        name = profiler.profile_name({"service_name": "shop-api", "env": "prod", "version": "1,2", "host": "h{1}=x"})
        self.assertEqual(name, "shop-api.wall{service_name=shop-api,env=prod,version=1_2,host=h_1__x}")
        self.assertEqual(profiler.profile_name({"service_name": "a", "env": None, "version": "", "host": "h"}), "a.wall{service_name=a,host=h}")


def _spin(until: threading.Event) -> None:
    while not until.is_set():
        sum(range(50))


def spin_in_span(until: threading.Event) -> None:
    _spin(until)


def spin_after_span(until: threading.Event) -> None:
    _spin(until)


def spin_in_ended_span(until: threading.Event) -> None:
    _spin(until)


def spin_in_task(until: threading.Event) -> None:
    _spin(until)


def blocked_at(depth: int, until: threading.Event) -> None:
    if depth:
        blocked_at(depth - 1, until)
    else:
        until.wait(10)


class SamplerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.sdk()

    def setUp(self):
        self.collector = support.Collector()
        config = SimpleNamespace(
            service="shop",
            env="test",
            version="1.0",
            hostname="box",
            endpoint=self.collector.url,
            export_timeout=5.0,
            shutdown_timeout=2.0,
            profiling_interval=60.0,
        )
        self.p = profiler.Profiler(config, {"Authorization": "Bearer vgi_test", "Content-Type": "application/json"})
        self.own = threading.get_ident()
        context.track_threads(True)

    def tearDown(self):
        context.track_threads(False)
        self.p.transport.close()
        self.collector.close()

    def sample_while(self, ready: threading.Event, times: int = 3) -> None:
        self.assertTrue(ready.wait(5))
        for _ in range(times):
            self.p.sample(self.own, 10_000_000)
            time.sleep(0.005)

    def upload(self) -> Tuple[Any, Dict[str, Any]]:
        self.sampled = self.p.samples
        self.assertTrue(self.p.upload())
        posts = self.collector.posts("/ingest")
        self.assertEqual(len(posts), 1)
        return posts[0], decode(posts[0].raw)

    def test_samples_carry_the_open_span_and_its_endpoint(self):
        in_span, after_span, in_ended = threading.Event(), threading.Event(), threading.Event()
        go_after, go_ended, done = threading.Event(), threading.Event(), threading.Event()
        ids: Dict[str, int] = {}

        def worker() -> None:
            with tracer.start_as_current_span("GET /orders/<int:pk>", kind="server") as root:
                with tracer.start_as_current_span("price") as child:
                    ids.update(root=root.span_id, child=child.span_id)
                    in_span.set()
                    spin_in_span(go_after)
            after_span.set()
            spin_after_span(go_ended)
            span = tracer.start_span("ended-but-current")
            context.set_current(span)
            span.end()
            in_ended.set()
            spin_in_ended_span(done)

        internal_stop = threading.Event()
        internal = context.internal_thread(internal_stop.wait, "opsvorn-test-internal")
        internal.start()
        with support.captured_spans():
            t = threading.Thread(target=worker, name="order-worker")
            t.start()
            try:
                self.sample_while(in_span)
                go_after.set()
                self.sample_while(after_span)
                go_ended.set()
                self.sample_while(in_ended)
            finally:
                go_after.set()
                go_ended.set()
                done.set()
                internal_stop.set()
                t.join(5)
                internal.join(5)

        request, p = self.upload()
        self.assertEqual(request.headers["authorization"], "Bearer vgi_test")
        self.assertEqual(request.headers["content-type"], "application/octet-stream")
        self.assertEqual(request.raw[:2], b"\x1f\x8b")
        query = {k: v[0] for k, v in parse_qs(request.query).items()}
        self.assertEqual(query["name"], "shop.wall{service_name=shop,env=test,version=1.0,host=box}")
        self.assertEqual((query["format"], query["spyName"], query["sampleRate"]), ("pprof", "pyspy", "100"))
        self.assertLessEqual(int(query["from"]), int(query["until"]))

        threads = {s["labels"]["thread name"] for s in p["samples"]}
        self.assertIn("order-worker", threads)
        self.assertNotIn("opsvorn-test-internal", threads)
        self.assertNotIn(threading.current_thread().name, threads)

        in_span_samples = by_function(p["samples"], "spin_in_span")
        self.assertTrue(in_span_samples)
        for s in in_span_samples:
            self.assertEqual(s["labels"]["span id"], ids["child"])
            self.assertEqual(s["labels"]["local root span id"], ids["root"])
            self.assertEqual(s["labels"]["trace endpoint"], "GET /orders/<int:pk>")
            self.assertEqual(s["labels"]["thread name"], "order-worker")
            self.assertEqual(s["values"][1], s["values"][0] * 10_000_000)
        for function in ("spin_after_span", "spin_in_ended_span"):
            samples = by_function(p["samples"], function)
            self.assertTrue(samples, function)
            for s in samples:
                self.assertNotIn("span id", s["labels"], function)
        self.assertEqual(sum(s["values"][0] for s in p["samples"]), self.sampled)

    def test_upload_starts_a_new_window_and_failures_are_dropped(self):
        ready = threading.Event()
        stop = threading.Event()
        t = threading.Thread(target=lambda: (ready.set(), _spin(stop)), name="spinner")
        t.start()
        try:
            self.sample_while(ready, 2)
            self.collector.responses.append((503, {}, b"busy"))
            self.assertFalse(self.p.upload())
            self.assertEqual((self.p.failures, self.p.samples, self.p._counts), (1, 0, {}))
            self.assertFalse(self.p.upload())  # nothing new: no request
            self.assertEqual(len(self.collector.posts("/ingest")), 1)
            self.sample_while(ready, 1)
        finally:
            stop.set()
            t.join(5)
        self.assertTrue(self.p.upload())
        self.assertEqual((self.p.uploads, len(self.collector.posts("/ingest"))), (1, 2))

    def test_distinct_stacks_are_capped(self):
        stop = threading.Event()
        threads = [threading.Thread(target=blocked_at, args=(depth, stop)) for depth in range(10)]
        for t in threads:
            t.start()
        try:
            time.sleep(0.05)
            with mock.patch.object(profiler, "MAX_KEYS", 4):
                self.p.sample(self.own, 10_000_000)
            self.assertEqual(len(self.p._counts), 5)
            self.assertGreaterEqual(self.p.dropped, 5)
        finally:
            stop.set()
            for t in threads:
                t.join(5)

    def test_event_loop_threads_use_the_running_task(self):
        ready, done = threading.Event(), threading.Event()
        ids: Dict[str, int] = {}

        async def idle() -> None:
            with tracer.start_as_current_span("idle-task") as span:
                ids["idle"] = span.span_id
                await asyncio.sleep(10)

        async def busy() -> None:
            with tracer.start_as_current_span("busy-task") as span:
                ids["busy"] = span.span_id
                await asyncio.sleep(0)
                ready.set()
                spin_in_task(done)

        async def main() -> None:
            waiting = asyncio.ensure_future(idle())
            await asyncio.sleep(0)
            await busy()
            waiting.cancel()

        with support.captured_spans():
            t = threading.Thread(target=lambda: asyncio.run(main()), name="event-loop")
            t.start()
            try:
                self.sample_while(ready)
                loop_tid = t.ident
                self.assertIn(loop_tid, context.loop_threads())
            finally:
                done.set()
                t.join(5)
        _, p = self.upload()
        samples = by_function(p["samples"], "spin_in_task")
        self.assertTrue(samples)
        for s in samples:
            if sys.version_info >= (3, 12):
                self.assertEqual(s["labels"].get("span id"), ids["busy"])
            else:
                self.assertNotIn("span id", s["labels"])

    def test_threads_whose_event_loop_ended_are_attributed_by_span_again(self):
        ready, done = threading.Event(), threading.Event()
        ids: Dict[str, int] = {}

        async def request() -> None:
            with tracer.start_as_current_span("in-loop"):
                await asyncio.sleep(0)

        def worker() -> None:
            asyncio.run(request())
            with tracer.start_as_current_span("after-loop") as span:
                ids["after"] = span.span_id
                ready.set()
                spin_in_span(done)

        with support.captured_spans():
            t = threading.Thread(target=worker, name="sync-after-loop")
            t.start()
            try:
                self.sample_while(ready)
                self.assertNotIn(t.ident, context.loop_threads())
            finally:
                done.set()
                t.join(5)
        _, p = self.upload()
        samples = by_function(p["samples"], "spin_in_span")
        self.assertTrue(samples)
        for s in samples:
            self.assertEqual(s["labels"].get("span id"), ids["after"])


class ProcessTest(unittest.TestCase):
    """The profiler in a real process: started by ``init()``, periodic and exit uploads, fork."""

    def setUp(self):
        self.collector = support.Collector()

    def tearDown(self):
        self.collector.close()

    def profiles(self) -> List[Tuple[Any, Dict[str, Any]]]:
        return [(r, decode(r.raw)) for r in self.collector.posts("/ingest")]

    def test_init_profiles_spans_uploads_periodically_and_after_fork(self):
        script = textwrap.dedent(
            """
            import os, sys, time, warnings
            import opsvorn_sdk
            from opsvorn_sdk import tracer

            opsvorn_sdk.init(endpoint=%r, ingest_key="vgi_e2e", service="prof-e2e", env="test", version="2.0",
                           profiling=True, profiling_interval=1, remote_sampling=False, runtime_metrics=False)

            def checkout_total(seconds):
                end = time.monotonic() + seconds
                n = 0
                while time.monotonic() < end:
                    n += sum(range(100))
                return n

            def child_work(seconds):
                return checkout_total(seconds)

            with tracer.start_as_current_span("GET /checkout", kind="server") as span:
                checkout_total(1.4)
            print("span", span.span_id, flush=True)
            if hasattr(os, "fork"):
                with warnings.catch_warnings():
                    warnings.simplefilter("ignore", DeprecationWarning)
                    pid = os.fork()
                if pid == 0:
                    with tracer.start_as_current_span("child job"):
                        child_work(0.3)
                    sys.exit(0)
                print("child", os.waitpid(pid, 0)[1], flush=True)
            """
            % self.collector.url
        )
        result = support.run_python(["-c", script])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("profiling=on", result.stderr)
        out = dict(line.split(" ", 1) for line in result.stdout.splitlines())
        span_id = int(out["span"])

        profiles = self.profiles()
        self.assertGreaterEqual(len(profiles), 2, "a periodic upload and the one at exit")
        for request, _ in profiles:
            self.assertEqual(request.headers["authorization"], "Bearer vgi_e2e")
            query = parse_qs(request.query)
            self.assertEqual(query["name"][0].split("{")[0], "prof-e2e.wall")
            self.assertIn("env=test", query["name"][0])
        samples = [s for _, p in profiles for s in p["samples"]]
        self.assertFalse([s for s in samples if s["labels"]["thread name"].startswith("opsvorn-")])
        hot = [s for s in by_function(samples, "checkout_total") if "child_work" not in names(s)]
        self.assertTrue(hot)
        labelled = [s for s in hot if s["labels"].get("span id") == span_id]
        # ~140 samples on an idle machine; a loaded CI box starves the sampler thread, so only
        # require clearly repeated sampling here and check the measured wall time below.
        self.assertGreaterEqual(sum(s["values"][0] for s in labelled), 25)
        self.assertEqual({s["labels"]["trace endpoint"] for s in labelled}, {"GET /checkout"})
        wall_seconds = sum(s["values"][1] for s in labelled) / 1e9
        self.assertGreater(wall_seconds, 0.7)
        self.assertLess(wall_seconds, 2.0)
        spans = {s["span_id"]: s for s in self.collector.spans()}
        self.assertIn("%016x" % span_id, spans)

        if hasattr(os, "fork"):
            self.assertEqual(out["child"], "0")
            child = [p for _, p in profiles if by_function(p["samples"], "child_work")]
            self.assertEqual(len(child), 1, "the child sends its own profile at exit")
            child_samples = child[0]["samples"]
            self.assertFalse([s for s in child_samples if "checkout_total" in names(s) and "child_work" not in names(s)])
            self.assertTrue([s for s in by_function(child_samples, "child_work") if s["labels"].get("trace endpoint") == "child job"])

    def test_launcher_with_dd_profiling_enabled_uploads_at_exit(self):
        script = "import time\nend = time.monotonic() + 0.3\nwhile time.monotonic() < end:\n    sum(range(100))\n"
        env = {"OPSVORN_ENDPOINT": self.collector.url, "OPSVORN_INGEST_KEY": "vgi_launch", "OPSVORN_SERVICE": "launched", "DD_PROFILING_ENABLED": "true", "OPSVORN_REMOTE_SAMPLING": "false"}
        result = support.run_python(["-c", script], env=env, launcher=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        profiles = self.profiles()
        self.assertEqual(len(profiles), 1)
        request, p = profiles[0]
        self.assertTrue(parse_qs(request.query)["name"][0].startswith("launched.wall{service_name=launched,"))
        # The sampler thread can be starved on a loaded machine, so only require that samples exist.
        self.assertGreater(sum(s["values"][0] for s in p["samples"]), 0)


if __name__ == "__main__":
    unittest.main()
