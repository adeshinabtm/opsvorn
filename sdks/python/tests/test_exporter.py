import email.utils
import json
import threading
import time
import unittest
import urllib.request

from tests import support
from opsvorn_sdk import exporter, trace
from opsvorn_sdk.config import load_config


def make_spans(n, prefix="span"):
    with support.captured_spans() as out:
        root = trace.start_span(prefix + "-root")
        for i in range(n - 1):
            trace.start_span("%s-%d" % (prefix, i), parent=root).end()
        root.end()
    return out


class ExporterTest(unittest.TestCase):
    def setUp(self):
        self.collector = support.Collector()
        self.exporters = []

    def tearDown(self):
        for exp in self.exporters:
            exp.shutdown(0.5)
        self.collector.close()

    def make(self, **options):
        opts = dict(endpoint=self.collector.url, ingest_key="secret-key", flush_interval=3600, metrics_interval=3600, max_retries=3)
        opts.update(options)
        exp = exporter.Exporter(load_config(opts, {}), {"service.name": "exporter-test"})
        self.exporters.append(exp)
        return exp

    def span_counts(self):
        return [sum(len(ss["spans"]) for rs in r.body["resourceSpans"] for ss in rs["scopeSpans"]) for r in self.collector.posts("/v1/traces")]

    def test_batches_gzip_and_headers(self):
        exp = self.make(batch_size=10)
        for span in make_spans(25):
            exp.add_span(span)
        self.assertTrue(exp.flush(5))
        self.assertEqual(self.span_counts(), [10, 10, 5])
        req = self.collector.posts("/v1/traces")[0]
        self.assertEqual(req.raw[:2], b"\x1f\x8b")
        self.assertEqual(req.headers["content-encoding"], "gzip")
        self.assertEqual(req.headers["content-type"], "application/json")
        self.assertEqual(req.headers["authorization"], "Bearer secret-key")
        self.assertTrue(req.headers["user-agent"].startswith("opsvorn-sdk-python/"))
        self.assertEqual(self.collector.spans()[0]["resource"]["service.name"], "exporter-test")
        self.assertEqual(exp.totals["spans"], 25)

    def test_full_batch_is_sent_without_waiting_for_the_interval(self):
        exp = self.make(batch_size=5)
        for span in make_spans(5):
            exp.add_span(span)
        self.assertTrue(self.collector.wait(lambda: self.span_counts() == [5], 5))

    def test_spans_queued_during_a_send_wait_for_a_full_batch_or_the_interval(self):
        exp = self.make(batch_size=5)
        sizes, release = [], threading.Event()
        send = exp._send

        def slow_send(kind, items):
            sizes.append(len(items))
            release.wait(5)
            return send(kind, items)

        exp._send = slow_send
        spans = make_spans(8)
        for span in spans[:5]:
            exp.add_span(span)
        deadline = time.monotonic() + 5
        while not sizes and time.monotonic() < deadline:
            time.sleep(0.01)
        for span in spans[5:]:
            exp.add_span(span)
        release.set()
        self.assertTrue(self.collector.wait(lambda: self.span_counts() == [5], 5))
        time.sleep(0.2)
        self.assertEqual(sizes, [5])
        self.assertTrue(exp.flush(5))
        self.assertEqual(self.span_counts(), [5, 3])

    def test_logs_are_exported(self):
        exp = self.make()
        exp.add_log({"timeUnixNano": "1", "severityNumber": 9, "severityText": "INFO", "body": {"stringValue": "hello"}, "attributes": []})
        self.assertTrue(exp.flush(5))
        self.assertEqual([r["body"] for r in self.collector.logs()], ["hello"])

    def test_retries_server_errors_and_honours_retry_after(self):
        self.collector.responses = [(503, {"Retry-After": "0"}, b"busy"), (429, {"Retry-After": "1"}, b"slow down")]
        exp = self.make()
        for span in make_spans(3):
            exp.add_span(span)
        started = time.monotonic()
        self.assertTrue(exp.flush(10))
        elapsed = time.monotonic() - started
        self.assertEqual(len(self.collector.posts("/v1/traces")), 3)
        self.assertGreaterEqual(elapsed, 0.9)
        self.assertEqual(exp.totals["spans"], 3)
        self.assertEqual(exp.totals["errors"], 0)

    def test_gives_up_after_max_retries(self):
        self.collector.responses = [(503, {"Retry-After": "0"}, b"")] * 5
        exp = self.make(max_retries=2)
        for span in make_spans(4):
            exp.add_span(span)
        exp.flush(5)
        self.assertEqual(len(self.collector.posts("/v1/traces")), 3)
        self.assertEqual(exp.spans_dropped, 4)
        self.assertEqual(exp.totals["errors"], 1)
        self.assertIn("503", exp.last_error)

    def test_client_errors_are_not_retried(self):
        self.collector.responses = [(400, {}, b"bad payload")]
        exp = self.make()
        for span in make_spans(2):
            exp.add_span(span)
        exp.flush(5)
        self.assertEqual(len(self.collector.posts("/v1/traces")), 1)
        self.assertEqual(exp.spans_dropped, 2)
        self.assertEqual(exp.last_error, "HTTP 400 bad payload")

    def test_error_message_comes_from_a_json_body(self):
        reason = 'Missing API key. Send an ingest key as "Authorization: Bearer vgi_..." or the X-Opsvorn-Key header'
        self.collector.responses = [(401, {}, json.dumps({"code": 16, "message": reason, "error": reason}).encode())]
        exp = self.make()
        exp.add_span(make_spans(1)[0])
        exp.flush(5)
        self.assertEqual(exp.last_error, "HTTP 401 " + reason)

    def test_payload_too_large_is_split(self):
        self.collector.responses = [(413, {}, b"")]
        exp = self.make()
        for span in make_spans(6):
            exp.add_span(span)
        self.assertTrue(exp.flush(5))
        self.assertEqual(self.span_counts(), [6, 3, 3])
        self.assertEqual(exp.totals["spans"], 6)

    def test_partial_success_counts_rejected_items(self):
        self.collector.responses = [(200, {}, b'{"partialSuccess": {"rejectedSpans": 2, "errorMessage": "too old"}}')]
        exp = self.make()
        for span in make_spans(5):
            exp.add_span(span)
        exp.flush(5)
        self.assertEqual((exp.spans_exported, exp.spans_dropped), (3, 2))

    def test_unreachable_endpoint_drops_after_retries(self):
        self.collector.close()
        exp = self.make(max_retries=0, export_timeout=1)
        for span in make_spans(2):
            exp.add_span(span)
        exp.flush(5)
        self.assertEqual(exp.spans_dropped, 2)
        self.assertTrue(exp.last_error)
        self.collector = support.Collector()

    def test_queue_limits(self):
        exp = self.make(max_queue_spans=5, max_queue_logs=2)
        for span in make_spans(8):
            exp.add_span(span)
        for i in range(4):
            exp.add_log({"timeUnixNano": "1", "severityNumber": 9, "body": {"stringValue": str(i)}, "attributes": []})
        self.assertEqual((exp.spans_dropped, exp.logs_dropped), (3, 2))
        self.assertTrue(exp.flush(5))
        self.assertEqual(self.span_counts(), [5])
        self.assertEqual(len(self.collector.logs()), 2)

    def test_self_metrics_report_drops(self):
        exp = self.make(max_queue_spans=1)
        for span in make_spans(3):
            exp.add_span(span)
        exp.flush(5, metrics=True)
        names = {m["name"]: m for m in self.collector.metrics()}
        dropped = names["opsvorn.sdk.spans.dropped"]["data"]["dataPoints"][0]
        self.assertEqual(dropped["asInt"], "2")
        self.assertEqual(names["opsvorn.sdk.spans.exported"]["data"]["dataPoints"][0]["asInt"], "1")

    def test_shutdown_flushes_and_closes(self):
        exp = self.make()
        for span in make_spans(4):
            exp.add_span(span)
        self.assertTrue(exp.shutdown(5))
        self.assertEqual(self.span_counts(), [4])
        exp.add_span(make_spans(1)[0])
        self.assertEqual(exp.spans_dropped, 1)
        self.assertTrue(exp.shutdown(1))

    def test_retry_after_parsing(self):
        self.assertEqual(exporter.retry_after("3"), 3.0)
        self.assertEqual(exporter.retry_after("600"), exporter.MAX_RETRY_AFTER)
        self.assertIsNone(exporter.retry_after("soon"))
        self.assertIsNone(exporter.retry_after(None))
        when = email.utils.formatdate(time.time() + 5, usegmt=True)
        self.assertAlmostEqual(exporter.retry_after(when), 5.0, delta=1.5)
        for attempt in range(6):
            self.assertLessEqual(exporter.backoff(attempt), exporter.MAX_BACKOFF * 1.25)


class SelfTracingTest(unittest.TestCase):
    def test_exports_are_not_traced_but_app_requests_are(self):
        import opsvorn_sdk

        collector = support.sdk()
        with opsvorn_sdk.tracer.start_as_current_span("job") as span:
            req = urllib.request.Request(collector.url + "/ping", data=b"{}", method="POST")
            urllib.request.urlopen(req, timeout=5).read()
        support.flush()
        support.flush()
        trace_spans = [s for s in collector.spans() if s["trace_id"] == span.trace_id_hex]
        self.assertEqual(sorted(s["name"] for s in trace_spans), ["POST", "job"])
        exports = [s for s in collector.spans() if "/v1/" in str(s["attributes"].get("url.full", ""))]
        self.assertEqual(exports, [])


if __name__ == "__main__":
    unittest.main()
