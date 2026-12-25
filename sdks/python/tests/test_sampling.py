import json
import unittest

from tests import support
from opsvorn_sdk import sampling, trace
from opsvorn_sdk.sampling import P56, RemoteStrategy, Sampler


class ConsistentSamplingTest(unittest.TestCase):
    def test_threshold_round_trip(self):
        for rate in (1.0, 0.5, 0.25, 0.1, 0.01, 0.001):
            t = sampling.threshold_for(rate)
            self.assertAlmostEqual(sampling.rate_for_threshold(sampling.decode_threshold(sampling.encode_threshold(t))), rate, places=6)
        self.assertEqual(sampling.encode_threshold(sampling.threshold_for(1.0)), "0")
        self.assertEqual(sampling.encode_threshold(sampling.threshold_for(0.5)), "8")
        self.assertIsNone(sampling.decode_threshold("xyz"))
        self.assertIsNone(sampling.decode_threshold("1" * 15))

    def test_decisions_are_consistent_and_nested(self):
        kept_10 = {t for t in range(1, 5000) if sampling.is_sampled(t * 0x9E3779B97F4A7C15 % P56, 0.1)}
        kept_50 = {t for t in range(1, 5000) if sampling.is_sampled(t * 0x9E3779B97F4A7C15 % P56, 0.5)}
        self.assertTrue(kept_10 <= kept_50)
        self.assertAlmostEqual(len(kept_50) / 4999, 0.5, delta=0.05)
        self.assertAlmostEqual(len(kept_10) / 4999, 0.1, delta=0.03)
        self.assertTrue(sampling.is_sampled(0, 1.0))
        self.assertFalse(sampling.is_sampled(P56 - 1, 0.0))

    def test_rv_overrides_trace_id_randomness(self):
        self.assertFalse(sampling.is_sampled(P56 - 1, 0.5, rv=0))
        self.assertTrue(sampling.is_sampled(0, 0.5, rv=P56 - 1))
        self.assertEqual(sampling.rv_from_tracestate("ot=rv:ffffffffffffff;th:8"), P56 - 1)

    def test_with_threshold_keeps_other_members(self):
        self.assertEqual(sampling.with_threshold("a=1,ot=rv:00000000000001,b=2", 0.25), "ot=rv:00000000000001;th:c,a=1,b=2")
        self.assertEqual(sampling.with_threshold("ot=th:8,a=1", None), "a=1")


class RemoteSamplingTest(unittest.TestCase):
    STRATEGY = {
        "strategyType": "PROBABILISTIC",
        "probabilisticSampling": {"samplingRate": 0.5},
        "operationSampling": {
            "defaultSamplingProbability": 0.2,
            "perOperationStrategies": [
                {"operation": "GET /health", "probabilisticSampling": {"samplingRate": 0}},
                {"operation": "/admin/*", "probabilisticSampling": {"samplingRate": 1}},
            ],
        },
    }

    def test_strategy_matching(self):
        s = RemoteStrategy(self.STRATEGY)
        self.assertEqual(s.default, 0.2)
        self.assertEqual(s.rate_for(["GET /health"]), 0.0)
        self.assertEqual(s.rate_for(["x", "/admin/users"]), 1.0)
        self.assertEqual(s.rate_for(["other"]), 0.2)
        self.assertEqual(RemoteStrategy({"probabilisticSampling": {"samplingRate": 2}}).default, 1.0)
        self.assertFalse(RemoteStrategy({}).usable)

    def test_poll_uses_etag_and_cache_control(self):
        calls = []
        replies = [
            (200, {"etag": '"v1"', "cache-control": "max-age=120"}, json.dumps(self.STRATEGY).encode()),
            (304, {}, b""),
            (404, {}, b""),
        ]

        def fetch(path, headers):
            calls.append((path, dict(headers)))
            return replies.pop(0)

        sampler = Sampler(1.0, "check out", True, poll_interval=60)
        self.assertTrue(sampler.due())
        sampler.poll(fetch)
        self.assertEqual(calls[0][0], "/sampling?service=check%20out")
        self.assertEqual(sampler.root_rate("GET /health", {}), 0.0)
        self.assertEqual(sampler.root_rate("GET", {"http.request.method": "GET", "http.route": "/health"}), 0.0)
        self.assertEqual(sampler.root_rate("job", {}), 0.2)
        self.assertFalse(sampler.due())
        sampler.poll(fetch)
        self.assertEqual(calls[1][1].get("If-None-Match"), '"v1"')
        self.assertIsNotNone(sampler.strategy)
        sampler.poll(fetch)
        self.assertIsNone(sampler.strategy)
        self.assertEqual(sampler.root_rate("job", {}), 1.0)

    def test_poll_sends_the_env_for_env_scoped_rules(self):
        calls = []
        sampler = Sampler(1.0, "checkout", True, env="prod eu")
        sampler.poll(lambda p, h: calls.append(p) or (404, {}, b""))
        self.assertEqual(calls, ["/sampling?service=checkout&env=prod%20eu"])

    def test_network_errors_keep_the_last_strategy(self):
        sampler = Sampler(1.0, "svc", True)
        sampler.poll(lambda p, h: (200, {}, json.dumps(self.STRATEGY).encode()))

        def broken(path, headers):
            raise OSError("connection refused")

        sampler.poll(broken)
        self.assertEqual(sampler.root_rate("job", {}), 0.2)
        sampler.poll(lambda p, h: (200, {}, b"not json"))
        self.assertEqual(sampler.root_rate("job", {}), 0.2)


class TraceBufferTest(unittest.TestCase):
    """Spans are buffered per trace until the local root ends; then the trace is kept or dropped
    as a whole. Traces with an error are always kept."""

    def run_trace(self, error=False):
        root = trace.start_span("root")
        child = trace.start_span("child", parent=root)
        grandchild = trace.start_span("grandchild", parent=child)
        if error:
            grandchild.set_status("error", "boom")
        grandchild.end()
        child.end()
        root.end()
        return root

    def test_rate_zero_drops_whole_traces(self):
        with support.captured_spans(rate=0.0) as out:
            self.run_trace()
        self.assertEqual(out, [])

    def test_errors_keep_unsampled_traces(self):
        with support.captured_spans(rate=0.0) as out:
            root = self.run_trace(error=True)
        self.assertEqual([s.name for s in out], ["grandchild", "child", "root"])
        self.assertTrue(all(s._rate == 1.0 and s.trace_id == root.trace_id for s in out))

    def test_spans_are_held_until_the_root_ends(self):
        with support.captured_spans(rate=1.0) as out:
            root = trace.start_span("root")
            child = trace.start_span("child", parent=root)
            child.end()
            self.assertEqual(out, [])
            root.end()
            self.assertEqual([s.name for s in out], ["child", "root"])
            late = trace.start_span("late", parent=root)
            late.end()
            self.assertEqual(out[-1].name, "late")

    def test_late_error_in_a_dropped_trace_is_still_exported(self):
        with support.captured_spans(rate=0.0) as out:
            root = trace.start_span("root")
            late = trace.start_span("late", parent=root)
            root.end()
            late.set_status("error")
            late.end()
        self.assertEqual([s.name for s in out], ["late"])

    def test_sample_rate_is_recorded_on_kept_spans(self):
        with support.captured_spans(rate=1.0) as out:
            self.run_trace()
        self.assertTrue(all(s._rate == 1.0 for s in out))

    def test_full_buffer_of_an_undecided_trace_drops_ok_spans(self):
        trace.take_dropped()
        with support.captured_spans(rate=0.0) as out:
            root = trace.start_span("root")
            for i in range(trace.MAX_BUFFERED_SPANS + 90):
                trace.start_span("ok-%d" % i, parent=root).end()
            failed = trace.start_span("failed", parent=root)
            failed.set_status("error")
            failed.end()
            root.end()
        names = [s.name for s in out]
        self.assertEqual(names[-2:], ["failed", "root"])
        self.assertEqual(len(names), trace.MAX_BUFFERED_SPANS + 1)
        self.assertNotIn("ok-0", names)
        self.assertEqual(trace.take_dropped(), 91)

    def test_kept_traces_flush_when_the_buffer_fills(self):
        with support.captured_spans(rate=1.0) as out:
            root = trace.start_span("root")
            for i in range(trace.MAX_BUFFERED_SPANS + 10):
                trace.start_span("ok-%d" % i, parent=root).end()
            self.assertEqual(len(out), trace.MAX_BUFFERED_SPANS)
            root.end()
        self.assertEqual(len(out), trace.MAX_BUFFERED_SPANS + 11)

    def test_open_traces_are_drained_at_shutdown(self):
        with support.captured_spans(rate=1.0) as out:
            root = trace.start_span("long-running")
            trace.start_span("finished-child", parent=root).end()
            trace.drain_open_groups()
            self.assertEqual([s.name for s in out], ["finished-child"])
            root.end()


if __name__ == "__main__":
    unittest.main()
