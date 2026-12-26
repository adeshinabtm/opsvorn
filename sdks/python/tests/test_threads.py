"""The SDK's own threads and processes that fork, as gunicorn, uWSGI and Celery do."""

from __future__ import annotations

import os
import subprocess
import sys
import unittest

from tests import support

BUSY = """
import logging, sys, threading, time
late, look_ups = [], []
def hook(event, args):
    name = threading.current_thread().name
    if event == "import" and name.startswith("opsvorn-"):
        late.append("%s imports %s" % (name, args[0]))
    elif event == "socket.getaddrinfo":
        look_ups.append(name)
sys.addaudithook(hook)
import opsvorn_sdk
opsvorn_sdk.init()
logging.getLogger().addHandler(logging.NullHandler())
end = time.time() + 2.5
while time.time() < end:
    with opsvorn_sdk.tracer.start_as_current_span("order"):
        try:
            {}["coupon"]
        except KeyError:
            logging.getLogger("shop").exception("no coupon")
    opsvorn_sdk.metrics.increment("orders")
    time.sleep(0.01)
opsvorn_sdk.shutdown()
print("late:", late, "first look-up:", look_ups[0])
"""

FORKING = """
import os, time
import opsvorn_sdk
opsvorn_sdk.init()
children = []
for i in range(15):
    time.sleep(0.003)
    pid = os.fork()
    if pid == 0:
        with opsvorn_sdk.tracer.start_as_current_span("child"):
            pass
        os._exit(0 if opsvorn_sdk.flush(10) else 1)
    children.append(pid)
end, codes = time.time() + 20, {}
while len(codes) < len(children) and time.time() < end:
    for pid in children:
        if pid not in codes:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                codes[pid] = status
    time.sleep(0.02)
for pid in children:
    if pid not in codes:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
print("delivered:", sum(status == 0 for status in codes.values()))
"""


class ThreadsTest(unittest.TestCase):
    def setUp(self) -> None:
        self.collector = support.Collector()
        self.addCleanup(self.collector.close)

    def run_app(self, code: str, *options: str) -> str:
        env = {
            "OPSVORN_ENDPOINT": self.collector.url, "OPSVORN_INGEST_KEY": "k", "OPSVORN_SERVICE": "shop", "OPSVORN_FLUSH_INTERVAL": "0.3",
            "OPSVORN_PROFILING": "1", "OPSVORN_PROFILING_INTERVAL": "1", "OPSVORN_DEBUGGER": "1", "OPSVORN_STARTUP_LOGS": "0",
        }
        done = subprocess.run(
            [sys.executable, "-W", "ignore", "-c", code], env=support.child_env(env), cwd=support.SDK_ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, timeout=60,
        )
        self.assertEqual(done.returncode, 0, done.stdout)
        return done.stdout.strip()

    def test_threads_leave_nothing_half_done(self) -> None:
        # A child forked during an import of another thread would wait for that import forever, and on
        # macOS it would crash when that thread was setting up the resolver.
        output = self.run_app(BUSY)
        self.assertIn("late: [] ", output)
        if sys.platform == "darwin":
            self.assertIn("first look-up: MainThread", output)
        self.assertLessEqual({"/v1/traces", "/v1/logs", "/v1/metrics"}, {r.path for r in self.collector.requests})

    @unittest.skipUnless(hasattr(os, "fork"), "needs fork")
    def test_children_forked_at_any_moment_deliver(self) -> None:
        self.assertEqual(self.run_app(FORKING), "delivered: 15")


if __name__ == "__main__":
    unittest.main()
