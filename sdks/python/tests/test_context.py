import asyncio
import os
import threading
import unittest
import warnings
from concurrent.futures import ThreadPoolExecutor

from tests import support
from opsvorn_sdk import context, trace, tracer


class ContextTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        support.sdk()

    def test_nested_spans_are_parented(self):
        with support.captured_spans() as out:
            with tracer.start_as_current_span("outer") as outer:
                with tracer.start_as_current_span("inner") as inner:
                    self.assertIs(trace.current_span(), inner)
                    self.assertIs(trace.entry_span(), outer)
                self.assertIs(trace.current_span(), outer)
            self.assertFalse(trace.current_span())
        self.assertEqual(inner.parent_span_id, outer.span_id)
        self.assertEqual([s.name for s in out], ["inner", "outer"])

    def test_threads_inherit_the_active_span(self):
        seen = {}
        with support.captured_spans():
            with tracer.start_as_current_span("request") as parent:

                def work():
                    seen["current"] = trace.current_span()
                    with tracer.start_as_current_span("in-thread") as child:
                        seen["child"] = child

                t = threading.Thread(target=work)
                t.start()
                t.join()
        self.assertIs(seen["current"], parent)
        self.assertEqual(seen["child"].parent_span_id, parent.span_id)

    def test_thread_started_outside_a_span_has_none(self):
        seen = []
        t = threading.Thread(target=lambda: seen.append(trace.current_span()))
        t.start()
        t.join()
        self.assertFalse(seen[0])

    def test_thread_pool_tasks_run_under_the_submitting_span(self):
        with support.captured_spans():
            with ThreadPoolExecutor(max_workers=2) as pool:
                with tracer.start_as_current_span("a") as a:
                    fa = pool.submit(trace.current_span)
                with tracer.start_as_current_span("b") as b:
                    fb = pool.submit(lambda: trace.current_span())
                outside = pool.submit(trace.current_span)
                self.assertIs(fa.result(), a)
                self.assertIs(fb.result(), b)
                self.assertFalse(outside.result())

    def test_asyncio_tasks_copy_the_context(self):
        async def child(name):
            await asyncio.sleep(0)
            with tracer.start_as_current_span(name) as span:
                await asyncio.sleep(0.01)
                return span

        async def main():
            with tracer.start_as_current_span("handler") as parent:
                spans = await asyncio.gather(child("x"), child("y"))
                loop_span = await asyncio.get_running_loop().run_in_executor(None, trace.current_span)
            return parent, spans, loop_span

        with support.captured_spans() as out:
            parent, (x, y), in_executor = asyncio.run(main())
        self.assertEqual({x.parent_span_id, y.parent_span_id}, {parent.span_id})
        self.assertIs(in_executor, parent)
        self.assertEqual(sorted(s.name for s in out), ["handler", "x", "y"])

    def test_async_decorator(self):
        @tracer.start_as_current_span()
        async def fetch_prices():
            return trace.current_span()

        with support.captured_spans() as out:
            span = asyncio.run(fetch_prices())
        self.assertTrue(span.name.endswith("fetch_prices"))
        self.assertEqual(out, [span])

    def test_suppressed_context_creates_no_spans(self):
        with context.suppressed():
            self.assertFalse(trace.start_span("hidden"))

    @unittest.skipUnless(hasattr(os, "fork"), "needs fork()")
    def test_forked_child_exports_its_own_spans(self):
        collector = support.sdk()
        support.flush()
        with tracer.start_as_current_span("parent-before-fork") as parent:
            r, w = os.pipe()
            with warnings.catch_warnings():
                # Python 3.12+ warns about forking with live threads; the SDK's exporter thread is expected here.
                warnings.simplefilter("ignore", DeprecationWarning)
                pid = os.fork()
            if pid == 0:  # pragma: no cover - runs in the child
                code = 1
                try:
                    os.close(r)
                    with tracer.start_as_current_span("in-child") as span:
                        span.set_attribute("child.pid", os.getpid())
                    import opsvorn_sdk

                    ok = opsvorn_sdk.flush(10)
                    os.write(w, ("%s %s" % (ok, span.trace_id_hex)).encode())
                    code = 0
                finally:
                    os._exit(code)
            os.close(w)
            data = b""
            while True:
                chunk = os.read(r, 1024)
                if not chunk:
                    break
                data += chunk
            os.close(r)
            _pid, status = os.waitpid(pid, 0)
        self.assertEqual(status, 0)
        ok, trace_id = data.decode().split()
        self.assertEqual(ok, "True")
        self.assertEqual(trace_id, parent.trace_id_hex)
        support.flush()
        child = support.spans_named(collector.spans(), "in-child")
        self.assertEqual(len(child), 1)
        self.assertEqual(child[0]["parent"], parent.span_id_hex)
        self.assertEqual(child[0]["attributes"]["child.pid"], pid)
        self.assertEqual(len(support.spans_named(collector.spans(), "parent-before-fork")), 1)


if __name__ == "__main__":
    unittest.main()
