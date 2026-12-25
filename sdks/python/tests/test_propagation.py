import unittest

from tests import support
from opsvorn_sdk import propagation, trace
from opsvorn_sdk.sampling import rate_from_tracestate

TID = 0x4BF92F3577B34DA6A3CE929D0E0E4736
SID = 0x00F067AA0BA902B7


class PropagationTest(unittest.TestCase):
    def setUp(self):
        propagation.configure(["tracecontext", "datadog"])

    def tearDown(self):
        propagation.configure(["tracecontext", "datadog"])

    def child_headers(self, parent, styles=None):
        with support.captured_spans():
            span = trace.start_span("client", parent=parent)
            headers = {}
            propagation.inject_with(span, headers.__setitem__, styles)
            span.end()
            return span, headers

    def test_w3c_round_trip(self):
        ctx = propagation.extract({"traceparent": "00-%032x-%016x-01" % (TID, SID), "tracestate": "vendor=x, other=y"})
        self.assertEqual((ctx.trace_id, ctx.span_id, ctx.sampled, ctx.is_remote), (TID, SID, True, True))
        self.assertEqual(ctx.trace_state, "vendor=x,other=y")
        span, headers = self.child_headers(ctx)
        self.assertEqual(span.trace_id, TID)
        self.assertEqual(span.parent_span_id, SID)
        self.assertEqual(headers["traceparent"], "00-%032x-%016x-01" % (TID, span.span_id))
        self.assertEqual(headers["tracestate"], "vendor=x,other=y")
        again = propagation.extract(headers)
        self.assertEqual((again.trace_id, again.span_id, again.sampled), (TID, span.span_id, True))

    def test_unsampled_parent_is_respected(self):
        ctx = propagation.extract({"traceparent": "00-%032x-%016x-00" % (TID, SID)})
        self.assertFalse(ctx.sampled)
        _span, headers = self.child_headers(ctx)
        self.assertTrue(headers["traceparent"].endswith("-00"))
        self.assertEqual(headers["x-datadog-sampling-priority"], "0")

    def test_datadog_round_trip_with_128_bit_ids(self):
        low, high = TID & ((1 << 64) - 1), TID >> 64
        ctx = propagation.extract(
            {
                "x-datadog-trace-id": str(low),
                "x-datadog-parent-id": str(SID),
                "x-datadog-sampling-priority": "2",
                "x-datadog-origin": "synthetics",
                "x-datadog-tags": "_dd.p.dm=-4,_dd.p.tid=%016x" % high,
            }
        )
        self.assertEqual((ctx.trace_id, ctx.span_id, ctx.sampled, ctx.origin), (TID, SID, True, "synthetics"))
        span, headers = self.child_headers(ctx)
        self.assertEqual(headers["x-datadog-trace-id"], str(low))
        self.assertEqual(headers["x-datadog-parent-id"], str(span.span_id))
        self.assertEqual(headers["x-datadog-sampling-priority"], "1")
        self.assertEqual(headers["x-datadog-tags"], "_dd.p.tid=%016x" % high)
        self.assertEqual(headers["x-datadog-origin"], "synthetics")
        self.assertEqual(propagation.extract(headers).trace_id, TID)

    def test_64_bit_datadog_trace_id(self):
        ctx = propagation.extract({"x-datadog-trace-id": "123", "x-datadog-parent-id": "456"})
        self.assertEqual((ctx.trace_id, ctx.span_id, ctx.sampled), (123, 456, None))
        _span, headers = self.child_headers(ctx)
        self.assertEqual(headers["traceparent"][3:35], "%032x" % 123)
        self.assertNotIn("x-datadog-tags", headers)

    def test_b3_single_and_multi(self):
        ctx = propagation.extract({"b3": "%032x-%016x-1" % (TID, SID)})
        self.assertEqual((ctx.trace_id, ctx.span_id, ctx.sampled), (TID, SID, True))
        ctx = propagation.extract({"X-B3-TraceId": "%016x" % 77, "X-B3-SpanId": "%016x" % SID, "X-B3-Sampled": "0"})
        self.assertEqual((ctx.trace_id, ctx.span_id, ctx.sampled), (77, SID, False))
        _span, headers = self.child_headers(propagation.extract({"b3": "%032x-%016x" % (TID, SID)}), ["b3", "b3multi"])
        self.assertTrue(headers["b3"].startswith("%032x-" % TID))
        self.assertEqual(headers["x-b3-traceid"], "%032x" % TID)
        self.assertEqual(headers["x-b3-sampled"], "1")

    def test_configured_styles_are_extracted_first(self):
        headers = {"traceparent": "00-%032x-%016x-01" % (TID, SID), "x-datadog-trace-id": "5", "x-datadog-parent-id": "6"}
        self.assertEqual(propagation.extract(headers).trace_id, TID)
        propagation.configure(["datadog"])
        self.assertEqual(propagation.extract(headers).trace_id, 5)
        _span, out = self.child_headers(propagation.extract(headers))
        self.assertEqual(sorted(out), ["x-datadog-parent-id", "x-datadog-sampling-priority", "x-datadog-trace-id"])

    def test_invalid_headers_are_ignored(self):
        bad = [
            {"traceparent": "00-%032x-%016x-01" % (0, SID)},
            {"traceparent": "00-%032x-%016x-01" % (TID, 0)},
            {"traceparent": "ff-%032x-%016x-01" % (TID, SID)},
            {"traceparent": "00-xyz-%016x-01" % SID},
            {"traceparent": "00-%032x-%016x-01-extra" % (TID, SID)},
            {"x-datadog-trace-id": "-1", "x-datadog-parent-id": "2"},
            {"x-datadog-trace-id": "abc", "x-datadog-parent-id": "2"},
            {"x-datadog-trace-id": str(1 << 64), "x-datadog-parent-id": "2"},
            {"b3": "nonsense"},
            {},
        ]
        for headers in bad:
            self.assertIsNone(propagation.extract(headers), headers)
        # a future traceparent version may carry more fields
        self.assertIsNotNone(propagation.extract({"traceparent": "01-%032x-%016x-01-extra" % (TID, SID)}))

    def test_header_carriers(self):
        pairs = [(b"TraceParent", ("00-%032x-%016x-01" % (TID, SID)).encode())]
        self.assertEqual(propagation.extract(pairs).trace_id, TID)
        environ = {"HTTP_TRACEPARENT": "00-%032x-%016x-01" % (TID, SID)}
        self.assertEqual(propagation.extract_with(propagation.environ_getter(environ)).span_id, SID)

    def test_sampling_threshold_travels_in_tracestate(self):
        with support.captured_spans(rate=0.5):
            for _ in range(200):
                span = trace.start_span("root")
                headers = {}
                propagation.inject_with(span, headers.__setitem__)
                span.end()
                if headers["traceparent"].endswith("-01"):
                    break
            else:
                self.fail("no trace was sampled at rate 0.5")
        self.assertEqual(rate_from_tracestate(headers["tracestate"]), 0.5)
        child = propagation.extract(headers)
        self.assertEqual(child.trace_state, "ot=th:8")
        group = trace.TraceGroup(child.trace_id, child)
        self.assertEqual((group.decision, group.rate), (True, 0.5))

    def test_inject_without_a_span_is_a_no_op(self):
        self.assertEqual(propagation.inject({}), {})
        self.assertEqual(propagation.headers_for(trace.NOOP_SPAN), [])


if __name__ == "__main__":
    unittest.main()
