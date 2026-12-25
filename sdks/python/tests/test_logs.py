import logging
import unittest

from tests import support
from opsvorn_sdk import context, logs, tracer


def shipped(collector, logger_name):
    return [r for r in collector.logs() if r["attributes"].get("logger.name") == logger_name]


class LogsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.collector = support.sdk()

    def setUp(self):
        support.flush()
        self.collector.clear()
        self.logger = logging.getLogger("tests.shop.%s" % self._testMethodName)
        self.logger.setLevel(logging.DEBUG)
        self.logger.propagate = False
        self.seen = []
        handler = logging.Handler()
        handler.emit = self.seen.append
        self.logger.addHandler(handler)
        self.addCleanup(self.logger.removeHandler, handler)

    def test_records_are_shipped_and_linked_to_the_active_span(self):
        with tracer.start_as_current_span("charge") as span:
            self.logger.info("charged %s", "ord-7", extra={"order_id": "ord-7", "amount": 12.5, "retry": False})
        self.logger.warning("after the span")
        records = shipped(support.flush(), self.logger.name)
        self.assertEqual([r["body"] for r in records], ["charged ord-7", "after the span"])
        linked, unlinked = records
        self.assertEqual(linked["trace_id"], span.trace_id_hex)
        self.assertEqual(linked["span_id"], span.span_id_hex)
        self.assertEqual((linked["severity"], linked["level"]), (9, "INFO"))
        attrs = linked["attributes"]
        self.assertEqual(attrs["code.function"], "test_records_are_shipped_and_linked_to_the_active_span")
        self.assertEqual(attrs["code.file.path"], __file__)
        self.assertIsInstance(attrs["code.line.number"], int)
        self.assertEqual((attrs["order_id"], attrs["amount"], attrs["retry"]), ("ord-7", 12.5, False))
        for key in logs.INJECTED_ATTRS:
            self.assertNotIn(key, attrs)
        self.assertEqual(linked["resource"]["service.name"], "sdk-tests")
        self.assertEqual(linked["resource"]["deployment.environment.name"], "test")
        self.assertIsNone(unlinked["trace_id"])
        self.assertEqual(unlinked["severity"], 13)
        self.assertEqual(len(self.seen), 2, "the app's own handlers still get every record")

    def test_level_threshold(self):
        self.logger.debug("too chatty")
        self.logger.info("kept")
        self.assertEqual([r["body"] for r in shipped(support.flush(), self.logger.name)], ["kept"])
        self.assertEqual(len(self.seen), 2)

    def test_exceptions_include_type_and_stack(self):
        try:
            {}["missing"]
        except KeyError:
            self.logger.exception("lookup failed")
        record = shipped(support.flush(), self.logger.name)[0]
        self.assertEqual(record["severity"], 17)
        self.assertEqual(record["attributes"]["exception.type"], "KeyError")
        self.assertEqual(record["attributes"]["exception.message"], "'missing'")
        self.assertIn("Traceback (most recent call last)", record["attributes"]["exception.stacktrace"])

    def test_an_exception_logged_after_its_span_ended_links_to_that_span(self):
        # uvicorn logs "Exception in ASGI application" once the request span has ended.
        try:
            with tracer.start_as_current_span("GET /err") as span:
                raise RuntimeError("upstream exploded")
        except RuntimeError as exc:
            self.logger.error("Exception in ASGI application", exc_info=exc)
        self.logger.error("never recorded", exc_info=ValueError("nope"))
        linked, unlinked = shipped(support.flush(), self.logger.name)
        self.assertEqual((linked["trace_id"], linked["span_id"]), (span.trace_id_hex, span.span_id_hex))
        self.assertIsNone(unlinked["trace_id"])
        record, plain = self.seen
        self.assertEqual((record.trace_id, record.span_id, record.__dict__["dd.span_id"]), (span.trace_id_hex, span.span_id_hex, str(span.span_id)))
        self.assertEqual(plain.trace_id, "0")

    def test_sdk_and_suppressed_records_are_not_shipped(self):
        logging.getLogger("opsvorn_sdk.tests").warning("internal")
        with context.suppressed():
            self.logger.error("from an SDK request")
        collector = support.flush()
        self.assertEqual(shipped(collector, "opsvorn_sdk.tests"), [])
        self.assertEqual(shipped(collector, self.logger.name), [])

    def test_correlation_fields_are_injected_into_records(self):
        with tracer.start_as_current_span("work") as span:
            self.logger.info("inside")
        self.logger.info("outside", extra={"version": "from-extra"})
        inside, outside = self.seen
        self.assertEqual(inside.trace_id, span.trace_id_hex)
        self.assertEqual(inside.span_id, span.span_id_hex)
        self.assertEqual(inside.__dict__["dd.trace_id"], span.trace_id_hex)
        self.assertEqual(inside.__dict__["dd.span_id"], str(span.span_id))
        self.assertEqual((inside.service, inside.env, inside.version), ("sdk-tests", "test", "1.2.3"))
        self.assertEqual(inside.__dict__["dd.service"], "sdk-tests")
        self.assertEqual((outside.trace_id, outside.span_id, outside.__dict__["dd.span_id"]), ("0", "0", "0"))
        self.assertEqual(outside.version, "from-extra")
        formatter = logging.Formatter("%(levelname)s [trace=%(trace_id)s span=%(span_id)s] %(message)s")
        self.assertEqual(formatter.format(inside), "INFO [trace=%s span=%s] inside" % (span.trace_id_hex, span.span_id_hex))
        attrs = shipped(support.flush(), self.logger.name)[1]["attributes"]
        self.assertEqual(attrs["version"], "from-extra")

    def test_correlation_fields_helper(self):
        self.assertEqual(logs.correlation_fields(), {"trace_id": "0", "span_id": "0", "service": "sdk-tests", "env": "test", "version": "1.2.3"})
        with tracer.start_as_current_span("work") as span:
            fields = logs.correlation_fields()
        self.assertEqual((fields["trace_id"], fields["span_id"]), (span.trace_id_hex, span.span_id_hex))

    def test_severity_numbers(self):
        levels = [logging.NOTSET, logging.DEBUG, logging.INFO, logging.WARNING, logging.ERROR, logging.CRITICAL, 25]
        self.assertEqual([logs.severity_number(n) for n in levels], [1, 5, 9, 13, 17, 21, 9])

    def test_basic_config_still_works(self):
        root = logging.getLogger()
        self.assertFalse([h for h in root.handlers if isinstance(h, logs.OpsvornHandler)])
        self.assertFalse([h for h in self.logger.handlers if isinstance(h, logs.OpsvornHandler)])


if __name__ == "__main__":
    unittest.main()
