import asyncio
import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import unittest

from tests import support
from opsvorn_sdk import hooks, tracer

CRASH = os.path.join(support.FIXTURES, "crash.py")


def launcher_env(collector, **extra):
    env = {
        "OPSVORN_ENDPOINT": collector.url,
        "OPSVORN_INGEST_KEY": "test-key",
        "OPSVORN_STARTUP_LOGS": "false",
        "OPSVORN_REMOTE_SAMPLING": "false",
        "OPSVORN_RUNTIME_METRICS": "false",
    }
    env.update(extra)
    return env


class InProcessHooksTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.sdk()

    def test_hooks_wrap_the_previous_ones(self):
        self.assertIs(sys.excepthook, hooks._sys_hook)
        self.assertTrue(callable(sys.excepthook.__wrapped__))
        self.assertIs(threading.excepthook, hooks._thread_hook)
        self.assertTrue(callable(threading.excepthook.__wrapped__))

    def test_thread_exceptions_are_recorded_and_still_printed(self):
        def work():
            raise ValueError("thread boom")

        stderr = io.StringIO()
        with support.captured_spans() as spans, contextlib.redirect_stderr(stderr):
            t = threading.Thread(target=work, name="worker-7")
            t.start()
            t.join()
        self.assertIn("Exception in thread worker-7", stderr.getvalue())
        self.assertIn("ValueError: thread boom", stderr.getvalue())
        self.assertEqual([s.name for s in spans], ["uncaught_exception"])
        span = spans[0]
        self.assertEqual(span.attributes["opsvorn.error.origin"], "threading.excepthook")
        self.assertEqual(span.attributes["thread.name"], "worker-7")
        self.assertEqual(span.status_code, 2)
        name, _ts, attrs = span.events[0]
        self.assertEqual((name, attrs["exception.type"], attrs["exception.escaped"]), ("exception", "ValueError", True))
        self.assertEqual(json.loads(attrs["opsvorn.exception.frames"])[-1]["function"].split(".")[-1], "work")

    def test_exceptions_already_recorded_by_a_span_are_not_repeated(self):
        def work():
            with tracer.start_as_current_span("job"):
                raise KeyError("gone")

        with support.captured_spans() as spans, contextlib.redirect_stderr(io.StringIO()):
            t = threading.Thread(target=work)
            t.start()
            t.join()
        self.assertEqual([s.name for s in spans], ["job"])

    def test_asyncio_handler_exceptions_are_recorded(self):
        seen = []

        def bad_callback():
            raise LookupError("callback failed")

        async def main():
            asyncio.get_running_loop().set_exception_handler(lambda loop, ctx: seen.append(ctx))
            asyncio.get_running_loop().call_soon(bad_callback)
            await asyncio.sleep(0.01)

        with support.captured_spans() as spans:
            asyncio.run(main())
        self.assertEqual(len(seen), 1, "the loop's own handler still runs")
        self.assertEqual([s.name for s in spans], ["uncaught_exception"])
        self.assertEqual(spans[0].attributes["opsvorn.error.origin"], "asyncio")
        self.assertIn("Exception in callback", spans[0].attributes["asyncio.message"])


class ProcessExitTest(unittest.TestCase):
    """The program's output and exit status are the same with and without the SDK."""

    def setUp(self):
        self.collector = support.Collector()
        self.addCleanup(self.collector.close)

    def test_uncaught_exception(self):
        plain = support.run_python([CRASH])
        traced = support.run_python([CRASH], env=launcher_env(self.collector, OPSVORN_SERVICE="crash"), launcher=True)
        self.assertEqual(plain.returncode, 1)
        self.assertEqual((traced.returncode, traced.stdout, traced.stderr), (plain.returncode, plain.stdout, plain.stderr))
        self.assertIn("RuntimeError: payment service down for ord-9", traced.stderr)

        spans = support.spans_named(self.collector.spans(), "uncaught_exception")
        self.assertEqual(len(spans), 1, "exported before the process exited")
        span = spans[0]
        self.assertEqual(span["resource"]["service.name"], "crash")
        self.assertEqual(span["attributes"]["opsvorn.error.origin"], "sys.excepthook")
        self.assertEqual(span["status"].get("code"), 2)
        frames = support.frames_of(span)
        self.assertEqual([f["function"] for f in frames], ["<module>", "charge"])
        self.assertEqual(frames[-1]["locals"], {"order_id": "'ord-9'", "attempts": "3"})
        logs = [r for r in self.collector.logs() if r["attributes"].get("logger.name") == "crash"]
        self.assertEqual([r["body"] for r in logs], ["about to crash"])

    def test_uncaught_exception_when_the_environment_brings_its_own_hook(self):
        # Ubuntu's Python replaces the hook in its sitecustomize and doesn't call the one it found.
        hook = "import sys\nfound = sys.excepthook\ndef hook(*exc):\n    sys.stderr.write('reported\\n')\n    %s(*exc)\nsys.excepthook = hook\n"
        for calls in ("sys.__excepthook__", "found"):
            with self.subTest(calls), tempfile.TemporaryDirectory() as path:
                with open(os.path.join(path, "sitecustomize.py"), "w") as f:
                    f.write(hook % calls)
                self.collector.clear()
                plain = support.run_python([CRASH], env={"PYTHONPATH": path})
                traced = support.run_python([CRASH], env=launcher_env(self.collector, PYTHONPATH=path), launcher=True)
                self.assertIn("reported\n", plain.stderr)
                self.assertEqual((traced.returncode, traced.stdout, traced.stderr), (plain.returncode, plain.stdout, plain.stderr))
                self.assertEqual(len(support.spans_named(self.collector.spans(), "uncaught_exception")), 1)

    def test_exit_codes(self):
        for code in ("import sys; sys.exit(3)", "import sys; sys.exit('fatal: bad config')", "raise KeyboardInterrupt"):
            plain = support.run_python(["-c", code])
            traced = support.run_python(["-c", code], env=launcher_env(self.collector), launcher=True)
            self.assertEqual((traced.returncode, traced.stderr), (plain.returncode, plain.stderr), code)
        self.assertEqual(support.spans_named(self.collector.spans(), "uncaught_exception"), [])


if __name__ == "__main__":
    unittest.main()
