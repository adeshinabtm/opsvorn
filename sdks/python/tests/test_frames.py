import dataclasses
import json
import os
import sys
import unittest

from tests import support
from opsvorn_sdk import errors, frames, tracer


@dataclasses.dataclass
class Card:
    card_last4: str
    holder: str


class Broken:
    def __repr__(self) -> str:
        raise RuntimeError("no repr for you")


def charge(order_id, password):
    items = ["sku-1", "sku-2"]
    dsn = "postgres://app:s3cret@db.internal:5432/shop"
    callback = "https://pay.example/cb?token=abc123&page=2"
    headers = {"Authorization": "Bearer xyz", "Accept": "application/json"}
    payment = Card("4242", "Ann")
    broken = Broken()
    blob = "x" * 5000
    raise ValueError("cannot charge %s" % order_id)  # the raise line


def place_order(order_id):
    total = 42
    charge(order_id, password="hunter2")


def checkout():
    order_id = "ord-7"
    place_order(order_id)


def recurse(depth):
    if depth == 0:
        raise KeyError("bottom")
    recurse(depth - 1)


def capture(fn, *args):
    try:
        fn(*args)
    except BaseException as e:
        return e
    raise AssertionError("expected an exception")


def frames_for(exc):
    attrs = errors.exception_attributes(exc)
    return json.loads(attrs["opsvorn.exception.frames"])


def named(frames_list, name):
    return [f for f in frames_list if (f.get("function") or "").split(".")[-1] == name]


class FramesTest(unittest.TestCase):
    def setUp(self):
        self.saved = (frames._redact, frames._locals_enabled, frames._root)
        frames.reset_after_fork()  # a fresh locals rate-limit bucket

    def tearDown(self):
        frames._redact, frames._locals_enabled, frames._root = self.saved

    def test_frames_are_ordered_outermost_first_with_source_context(self):
        exc = capture(checkout)
        out = frames_for(exc)
        names = [f["function"].split(".")[-1] for f in out]
        self.assertEqual(names, ["capture", "checkout", "place_order", "charge"])
        last = out[-1]
        self.assertTrue(last["in_app"])
        self.assertEqual(last["file"], __file__)
        self.assertEqual(last["module"], __name__)
        self.assertIn("the raise line", last["context_line"])
        self.assertEqual(len(last["pre_context"]), 2)
        self.assertIn("blob =", last["pre_context"][-1])
        self.assertEqual(len(last["post_context"]), 2)
        with open(__file__) as fh:
            lines = fh.read().splitlines()
        self.assertEqual(lines[last["line"] - 1], last["context_line"])
        if sys.version_info >= (3, 11):
            self.assertEqual(last["column"], lines[last["line"] - 1].index("raise") + 1)
        attrs = errors.exception_attributes(exc)
        self.assertEqual(attrs["exception.type"], "ValueError")
        self.assertEqual(attrs["exception.message"], "cannot charge ord-7")
        self.assertTrue(attrs["exception.stacktrace"].startswith("Traceback (most recent call last):"))
        self.assertTrue(attrs["exception.stacktrace"].rstrip().endswith("ValueError: cannot charge ord-7"))

    def test_library_frames_are_not_in_app(self):
        exc = capture(json.loads, "{broken")
        out = frames_for(exc)
        self.assertTrue(out[0]["in_app"])
        library = [f for f in out if f["file"].endswith(os.path.join("json", "decoder.py"))]
        self.assertTrue(library)
        self.assertTrue(all(not f["in_app"] and "locals" not in f for f in library))
        self.assertEqual(errors.exception_attributes(exc)["exception.type"], "json.decoder.JSONDecodeError")

    def test_console_script_wrappers_are_not_in_app(self):
        # A server started as `venv/bin/uvicorn` has the wrapper pip wrote as its outermost frame.
        import sysconfig

        self.assertFalse(frames.is_in_app(os.path.join(sysconfig.get_paths()["scripts"], "uvicorn")))
        self.assertTrue(frames.is_in_app(__file__))

    def test_locals_are_captured_redacted_and_bounded(self):
        out = frames_for(capture(checkout))
        local = named(out, "charge")[0]["locals"]
        self.assertEqual(local["order_id"], "'ord-7'")
        self.assertEqual(local["password"], frames.REDACTED)
        self.assertEqual(local["items"], "['sku-1', 'sku-2']")
        self.assertEqual(local["dsn"], "'postgres://app:[redacted]@db.internal:5432/shop'")
        self.assertEqual(local["callback"], "'https://pay.example/cb?token=[redacted]&page=2'")
        self.assertEqual(local["headers"], "{'Authorization': [redacted], 'Accept': 'application/json'}")
        self.assertEqual(local["payment"], "Card(card_last4=[redacted], holder='Ann')")
        self.assertIn("repr failed: RuntimeError", local["broken"])
        self.assertLessEqual(len(local["blob"]), frames.MAX_VALUE)
        self.assertTrue(local["blob"].endswith("\u2026"))
        self.assertEqual(named(out, "place_order")[0]["locals"], {"order_id": "'ord-7'", "total": "42"})

    def test_locals_only_for_the_five_innermost_in_app_frames(self):
        out = frames_for(capture(recurse, 8))
        depths = [f["locals"]["depth"] for f in out if "locals" in f]
        self.assertEqual(depths, ["4", "3", "2", "1", "0"])
        self.assertEqual(len(named(out, "recurse")), 9)

    def test_locals_capture_can_be_disabled(self):
        frames.configure(locals_enabled=False)
        out = frames_for(capture(checkout))
        self.assertFalse([f for f in out if "locals" in f])
        self.assertIn("context_line", out[-1])

    def test_custom_redaction_pattern(self):
        frames.configure(redact="order")
        local = named(frames_for(capture(checkout)), "charge")[0]["locals"]
        self.assertEqual(local["order_id"], frames.REDACTED)
        self.assertEqual(local["password"], "'hunter2'")

    def test_paths_relative_to_the_source_root(self):
        frames.configure(root=support.SDK_ROOT)
        out = frames_for(capture(checkout))
        self.assertEqual(out[-1]["path"], "tests/test_frames.py")
        library = [f for f in frames_for(capture(json.loads, "{")) if not f["in_app"]]
        self.assertTrue(library and all("path" not in f for f in library))

    def test_chained_exceptions_are_separated_by_markers(self):
        def convert():
            try:
                recurse(1)
            except KeyError as e:
                raise RuntimeError("lookup failed") from e

        def implicit():
            try:
                recurse(0)
            except KeyError:
                raise TypeError("while handling")

        out = frames_for(capture(convert))
        markers = [f for f in out if f.get("chained")]
        self.assertEqual(markers, [{"function": "", "file": "", "line": 0, "in_app": False, "chained": "cause", "exception": "KeyError: 'bottom'"}])
        cut = out.index(markers[0])
        self.assertEqual(out[cut - 1]["function"].split(".")[-1], "recurse")
        self.assertEqual(out[-1]["function"].split(".")[-1], "convert")
        self.assertIn("The above exception was the direct cause", errors.exception_attributes(capture(convert))["exception.stacktrace"])

        out = frames_for(capture(implicit))
        self.assertEqual([f["chained"] for f in out if f.get("chained")], ["context"])

    def test_deep_stacks_keep_the_outer_and_inner_frames(self):
        out = frames_for(capture(recurse, 100))
        omitted = [f for f in out if f.get("omitted")]
        self.assertEqual(len(omitted), 1)
        self.assertEqual(len(out), frames.KEEP_OUTER + frames.KEEP_INNER + 1)
        self.assertEqual(omitted[0]["omitted"], 102 - frames.KEEP_OUTER - frames.KEEP_INNER)
        self.assertEqual(out[0]["function"].split(".")[-1], "capture")
        self.assertEqual(out[-1]["locals"], {"depth": "0"})

    def test_json_is_shrunk_to_the_size_limit(self):
        def huge(depth):
            a, b, c, d, e, f, g, h = ("v" * 190,) * 8
            if depth == 0:
                raise OverflowError("big")
            huge(depth - 1)

        text = errors.exception_attributes(capture(huge, 60))["opsvorn.exception.frames"]
        self.assertLess(len(text.encode()), frames.MAX_JSON)
        out = json.loads(text)
        self.assertEqual(out[-1]["function"].split(".")[-1], "huge")
        self.assertEqual(out[-1]["context_line"].strip(), 'raise OverflowError("big")')
        big = [{"function": "f%d" % i, "file": "/app/x.py", "line": i, "in_app": True, "context_line": "y" * 400, "locals": {"v%d" % j: "z" * 190 for j in range(30)}} for i in range(60)]
        text = frames.to_json(big)
        self.assertLess(len(text.encode()), frames.MAX_JSON)
        self.assertEqual(json.loads(text)[-1]["function"], "f59")
        self.assertIsNone(frames.to_json([]))

    def test_exception_info_is_computed_once(self):
        exc = capture(checkout)
        first = errors.exception_attributes(exc)
        self.assertEqual(errors.exception_attributes(exc), first)
        with support.captured_spans() as spans:
            with tracer.start_as_current_span("outer") as outer:
                with tracer.start_as_current_span("inner") as inner:
                    inner.record_exception(exc)
                outer.record_exception(exc)
        self.assertEqual(spans[0].events[0][2], spans[1].events[0][2])
        self.assertEqual(spans[0].events[0][2]["opsvorn.exception.frames"], first["opsvorn.exception.frames"])

    def test_sdk_frames_are_left_out(self):
        with support.captured_spans() as spans:
            with self.assertRaises(ValueError):
                with tracer.start_as_current_span("work"):
                    checkout()
        attrs = spans[0].events[0][2]
        sdk_dir = os.path.dirname(frames.__file__)
        self.assertNotIn(sdk_dir, attrs["exception.stacktrace"])
        self.assertFalse([f for f in json.loads(attrs["opsvorn.exception.frames"]) if f["file"].startswith(sdk_dir)])
        self.assertTrue(attrs["exception.escaped"])

    def test_safe_repr_limits_and_special_values(self):
        self.assertEqual(frames.safe_repr(None), "None")
        self.assertEqual(frames.safe_repr(10 ** 400), "<int with 1329 bits>")
        self.assertEqual(frames.safe_repr(list(range(20))), "[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, \u2026]")
        self.assertEqual(frames.safe_repr({"a": {"b": {"c": {"d": 1}}}}), "{'a': {'b': {'c': {\u2026}}}}")
        self.assertEqual(frames.safe_repr((1,)), "(1,)")
        self.assertEqual(frames.safe_repr(set()), "set()")
        self.assertEqual(frames.safe_repr(b"\x00" * 300)[-1], "\u2026")
        self.assertTrue(frames.safe_repr(os.environ).startswith("<os.environ ("))
        self.assertEqual(frames.safe_repr(len), "<function len>")
        self.assertEqual(frames.safe_repr(Card), "<class Card>")
        environ = {
            "wsgi.version": (1, 0), "REQUEST_METHOD": "GET", "PATH_INFO": "/cart", "HOME": "/home/app",
            "AWS_SECRET_ACCESS_KEY": "nope", "HTTP_COOKIE": "sid=1", "HTTP_ACCEPT": "*/*",
        }
        text = frames.safe_repr(environ)
        self.assertIn("'PATH_INFO': '/cart'", text)
        self.assertIn("'HTTP_COOKIE': [redacted]", text)
        self.assertNotIn("HOME", text)
        self.assertNotIn("AWS_SECRET", text)

    def test_scrub_text(self):
        self.assertEqual(frames.scrub_text("session=abc; theme=dark"), "session=[redacted]; theme=dark")
        self.assertEqual(frames.scrub_text("redis://:pw@cache:6379/0"), "redis://:[redacted]@cache:6379/0")
        self.assertEqual(frames.scrub_text("mailto:ann@example.com"), "mailto:ann@example.com")
        self.assertEqual(frames.scrub_text("a" * 100000 + "=1"), "a" * 100000 + "=1")

    def test_long_stack_text_keeps_the_innermost_lines(self):
        text = "Traceback (most recent call last):\n" + "".join('  File "/app/x.py", line %d, in f\n    f()\n' % i for i in range(1000)) + "RecursionError: deep\n"
        limited = errors._limit_lines(text)
        lines = limited.splitlines()
        self.assertLessEqual(len(lines), errors.MAX_STACK_LINES)
        self.assertEqual(lines[0], "Traceback (most recent call last):")
        self.assertEqual(lines[-1], "RecursionError: deep")
        self.assertTrue(any("lines omitted" in line for line in lines))


if __name__ == "__main__":
    unittest.main()
