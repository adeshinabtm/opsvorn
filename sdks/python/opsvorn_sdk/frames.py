"""Structured stack frames for ``opsvorn.exception.frames``: source context and local variables.

The attribute is a JSON array ordered outermost call first (the last frame is where the exception
was raised). Each frame is ``{function, file, line, column?, module, in_app, path?, context_line,
pre_context, post_context, locals?}`` (``path`` is the file relative to the repository root when
the SDK knows it); ``locals`` is captured for up to 5 innermost in-app frames with reprlib-style
limits, and the whole array stays under 24 KB.

Redaction: variables and dict keys whose name matches the pattern, ``name=value`` pairs inside
strings (query strings, cookies, DSNs) and ``user:password@`` in URLs. A WSGI ``environ`` keeps only
its request keys (wsgiref copies the whole process environment into it) and ``os.environ`` is
summarized.
"""

from __future__ import annotations

import itertools
import json
import linecache
import os
import re
import sys
import sysconfig
import threading
import time
import types
from typing import Any, Dict, List, Optional, Tuple

from .config import DEFAULT_REDACT

MAX_VALUE = 200
MAX_VARS = 30
MAX_DEPTH = 3
MAX_ITEMS = 10
MAX_LINE = 500
CONTEXT_LINES = 2
LOCALS_FRAMES = 5
MAX_FRAMES = 64
KEEP_OUTER = 10
KEEP_INNER = 50
MAX_JSON = 24 * 1024
REDACTED = "[redacted]"

# both patterns only start at the beginning of a word run, which keeps them linear on long strings
_URL_CREDENTIALS = re.compile(r"(?<![\w+.-])([A-Za-z][\w+.-]*://)([^/\s:@'\"]*):([^/\s@'\"]+)@")
_PAIRS = re.compile(r"(?<![\w.-])([\w.-]+)=('[^']*'|\"[^\"]*\"|[^\s&;,'\")\]}>]+)")

_redact = re.compile(DEFAULT_REDACT, re.IGNORECASE)
_locals_enabled = True
_root: Optional[str] = None
_SDK_DIR = os.path.dirname(os.path.abspath(__file__))
_lib_dirs: Optional[Tuple[str, ...]] = None
_in_app_cache: Dict[str, bool] = {}


def configure(redact: Optional[str] = None, locals_enabled: Optional[bool] = None, root: Optional[str] = None) -> None:
    """``root`` is the directory matching the repository root (frames under it get a ``path``)."""
    global _redact, _locals_enabled, _root
    _library_dirs()  # imports modules, which threads of the SDK must not do (exporter.py)
    if redact:
        try:
            _redact = re.compile(redact, re.IGNORECASE)
        except re.error:
            pass
    if locals_enabled is not None:
        _locals_enabled = bool(locals_enabled)
    if root:
        try:
            _root = os.path.normcase(os.path.abspath(root)).rstrip(os.sep) + os.sep
        except Exception:
            _root = None


def is_redacted_name(name: Any) -> bool:
    return isinstance(name, str) and _redact.search(name) is not None


def _pair(m: "re.Match[str]") -> str:
    return m.group(1) + "=" + REDACTED if _redact.search(m.group(1)) else m.group(0)


def scrub_text(text: str) -> str:
    """Masks ``user:password@`` in URLs and the values of sensitive ``name=value`` pairs."""
    if "=" in text:
        text = _PAIRS.sub(_pair, text)
    if "@" in text and "://" in text:
        text = _URL_CREDENTIALS.sub("\\1\\2:" + REDACTED + "@", text)
    return text


# WSGI environ keys describing the request (the rest is the copied process environment)
_WSGI_KEYS = frozenset(
    (
        "REQUEST_METHOD", "SCRIPT_NAME", "PATH_INFO", "QUERY_STRING", "CONTENT_TYPE", "CONTENT_LENGTH",
        "SERVER_NAME", "SERVER_PORT", "SERVER_PROTOCOL", "REMOTE_ADDR", "REMOTE_HOST", "wsgi.url_scheme",
    )
)


def _dict_items(v: Dict[Any, Any]) -> Any:
    if "wsgi.version" in v and "REQUEST_METHOD" in v:
        return ((k, x) for k, x in v.items() if k in _WSGI_KEYS or (isinstance(k, str) and k.startswith("HTTP_")))
    return v.items()


# ------------------------------------------------------------------------------------------- in_app


def _library_dirs() -> Tuple[str, ...]:
    global _lib_dirs
    if _lib_dirs is None:
        dirs = set()
        try:
            paths = sysconfig.get_paths()
            # "scripts" holds the console-script wrappers (a virtualenv's bin/uvicorn, bin/gunicorn).
            for key in ("stdlib", "platstdlib", "purelib", "platlib", "scripts"):
                p = paths.get(key)
                if p:
                    dirs.add(os.path.normcase(os.path.realpath(p)))
                    dirs.add(os.path.normcase(os.path.abspath(p)))
        except Exception:
            pass
        for p in (getattr(sys, "base_prefix", None), getattr(sys, "prefix", None)):
            if p:
                lib = os.path.join(p, "lib", "python%d.%d" % sys.version_info[:2])
                dirs.add(os.path.normcase(os.path.realpath(lib)))
                dirs.add(os.path.normcase(os.path.abspath(lib)))
        sdk = os.path.normcase(os.path.realpath(_SDK_DIR))
        dirs.add(sdk)
        dirs.add(os.path.normcase(_SDK_DIR))
        _lib_dirs = tuple(d.rstrip(os.sep) + os.sep for d in dirs if d)
    return _lib_dirs


def is_in_app(filename: str) -> bool:
    """False for stdlib, site-packages/dist-packages, console scripts, the SDK and synthetic ``<...>`` files."""
    cached = _in_app_cache.get(filename)
    if cached is not None:
        return cached
    result = _compute_in_app(filename)
    if len(_in_app_cache) > 4096:
        _in_app_cache.clear()
    _in_app_cache[filename] = result
    return result


def _compute_in_app(filename: str) -> bool:
    if not filename or (filename.startswith("<") and filename.endswith(">")):
        return False
    norm = filename.replace("\\", "/")
    if "/site-packages/" in norm or "/dist-packages/" in norm:
        return False
    try:
        full = os.path.normcase(os.path.abspath(filename))
        real = os.path.normcase(os.path.realpath(filename))
    except Exception:
        return True
    for d in _library_dirs():
        if full.startswith(d) or real.startswith(d):
            return False
    return True


# -------------------------------------------------------------------------------------- safe repr


def _cut(s: str, limit: int) -> str:
    return s if len(s) <= limit else s[: max(0, limit - 1)] + "\u2026"


def _type_name(v: Any) -> str:
    try:
        return type(v).__qualname__
    except Exception:
        return "object"


def _special(v: Any) -> Optional[str]:
    """Placeholders for values whose repr would run queries or evaluate lazy objects."""
    t = type(v)
    mod = getattr(t, "__module__", "") or ""
    if mod == "os" and t.__name__ == "_Environ":
        return "<os.environ (%d variables)>" % len(v)
    if mod.startswith("django."):
        name = t.__name__
        if name in ("QuerySet", "RawQuerySet") or name.endswith("QuerySet"):
            return "<%s (not evaluated)>" % name
        if mod.startswith("django.utils.functional") and "Lazy" in name:
            return "<%s (not evaluated)>" % name
        if name in ("RelatedManager", "ManyRelatedManager") or name.endswith("Manager"):
            return "<%s>" % name
    if mod.startswith("sqlalchemy.orm") and t.__name__ in ("Query", "AppenderQuery"):
        return "<%s (not evaluated)>" % t.__name__
    return None


def safe_repr(value: Any, limit: int = MAX_VALUE, depth: int = 0) -> str:
    """A bounded repr that never raises (failing ``__repr__`` calls are reported, not propagated)."""
    try:
        return _cut(_repr(value, depth, limit), limit)
    except Exception as e:
        return "<%s object (repr failed: %s)>" % (_type_name(value), type(e).__name__)


def _repr(v: Any, depth: int, limit: int) -> str:
    t = type(v)
    if t is str:
        text = scrub_text(v[: limit * 4])
        return repr(text[:limit]) + ("\u2026" if len(text) > limit or len(v) > limit * 4 else "")
    if v is None or t is bool or t is float or t is complex:
        return repr(v)
    if t is int:
        if v.bit_length() > 1000:
            return "<int with %d bits>" % v.bit_length()
        return repr(v)
    if t is bytes or t is bytearray:
        return repr(v[:limit]) + ("\u2026" if len(v) > limit else "")
    special = _special(v)
    if special is not None:
        return special
    if isinstance(v, dict):
        if depth >= MAX_DEPTH:
            return "{\u2026}"
        parts: List[str] = []
        size = 0
        n = 0
        for k, x in _dict_items(v):
            if n >= MAX_ITEMS or size > limit:
                parts.append("\u2026")
                break
            kr = safe_repr(k, limit, depth + 1)
            xr = REDACTED if is_redacted_name(k) else safe_repr(x, limit, depth + 1)
            item = kr + ": " + xr
            parts.append(item)
            size += len(item) + 2
            n += 1
        body = "{" + ", ".join(parts) + "}"
        return body if t is dict else "%s(%s)" % (t.__name__, body)
    if isinstance(v, (list, tuple, set, frozenset)) or t.__name__ == "deque":
        if t is tuple:
            open_, close = "(", ",)" if len(v) == 1 else ")"
        elif t is list:
            open_, close = "[", "]"
        elif t is set:
            open_, close = "{", "}"
        else:
            open_, close = t.__name__ + "([", "])"
        if depth >= MAX_DEPTH:
            return open_ + "\u2026" + close
        if isinstance(v, (set, frozenset)) and not v:
            return "set()" if t is set else t.__name__ + "()"
        parts = []
        size = 0
        for i, x in enumerate(itertools.islice(v, MAX_ITEMS + 1)):
            if i >= MAX_ITEMS or size > limit:
                parts.append("\u2026")
                break
            r = safe_repr(x, limit, depth + 1)
            parts.append(r)
            size += len(r) + 2
        return open_ + ", ".join(parts) + close
    if isinstance(v, (types.FunctionType, types.MethodType, types.BuiltinFunctionType)):
        return "<function %s>" % getattr(v, "__qualname__", getattr(v, "__name__", "?"))
    if isinstance(v, type):
        return "<class %s>" % getattr(v, "__qualname__", "?")
    try:
        r = repr(v)
    except Exception as e:
        return "<%s object (repr failed: %s)>" % (_type_name(v), type(e).__name__)
    if not isinstance(r, str):
        return "<%s object>" % _type_name(v)
    return scrub_text(r[: limit * 4])


# ------------------------------------------------------------------------------------------- locals


class _Bucket:
    """Token bucket limiting locals capture (repr calls cost CPU) to ~10 exceptions per second."""

    def __init__(self, rate: float = 10.0, burst: float = 10.0) -> None:
        self.rate = rate
        self.burst = burst
        self.tokens = burst
        self.at = time.monotonic()
        self.lock = threading.Lock()

    def take(self) -> bool:
        with self.lock:
            now = time.monotonic()
            self.tokens = min(self.burst, self.tokens + (now - self.at) * self.rate)
            self.at = now
            if self.tokens >= 1.0:
                self.tokens -= 1.0
                return True
            return False


_bucket = _Bucket()


def reset_after_fork() -> None:
    global _bucket
    _bucket = _Bucket()


def frame_locals(frame: types.FrameType) -> Dict[str, str]:
    module_level = frame.f_code.co_name == "<module>"
    try:
        items = list(frame.f_locals.items())
    except Exception:
        return {}
    out: Dict[str, str] = {}
    for name, value in items:
        if len(out) >= MAX_VARS:
            break
        if not isinstance(name, str) or (name.startswith("__") and name.endswith("__")):
            continue
        if isinstance(value, types.ModuleType):
            continue
        if module_level and (
            isinstance(value, (type, types.FunctionType, types.BuiltinFunctionType)) or name.startswith("_")
        ):
            continue
        if is_redacted_name(name):
            out[name] = REDACTED
            continue
        out[name] = safe_repr(value)
    return out


# ------------------------------------------------------------------------------------------- frames

Entry = Tuple[types.FrameType, int, int]


def relative_path(filename: str) -> Optional[str]:
    """``filename`` relative to the configured source root (the repository checkout), if under it."""
    root = _root
    if not root or not filename or filename.startswith("<"):
        return None
    try:
        full = os.path.abspath(filename)
    except Exception:
        return None
    for candidate in (full, os.path.realpath(full)):
        if os.path.normcase(candidate).startswith(root):
            rel = candidate[len(root):]
            return rel.replace(os.sep, "/") if rel else None
    return None


def _line(filename: str, lineno: int) -> Optional[str]:
    if lineno <= 0:
        return None
    try:
        text = linecache.getline(filename, lineno)
    except Exception:
        return None
    if not text:
        return None
    return _cut(text.rstrip("\r\n"), MAX_LINE)


def _column(code: types.CodeType, lasti: int) -> Optional[int]:
    positions = getattr(code, "co_positions", None)
    if positions is None or lasti is None or lasti < 0:
        return None
    try:
        pos = next(itertools.islice(positions(), lasti // 2, None))
        col = pos[2]
        return None if col is None else col + 1
    except Exception:
        return None


def _frame_entry(frame: types.FrameType, lineno: int, lasti: int, checked: set) -> Dict[str, Any]:
    code = frame.f_code
    filename = code.co_filename
    try:
        g = frame.f_globals
        module = g.get("__name__") if isinstance(g, dict) else None
    except Exception:
        g, module = None, None
    if filename not in checked:
        checked.add(filename)
        try:
            linecache.checkcache(filename)
            if isinstance(g, dict):
                linecache.lazycache(filename, g)
        except Exception:
            pass
    entry: Dict[str, Any] = {
        "function": getattr(code, "co_qualname", None) or code.co_name,
        "file": filename,
        "line": lineno,
    }
    column = _column(code, lasti)
    if column is not None:
        entry["column"] = column
    entry["module"] = module if isinstance(module, str) else None
    entry["in_app"] = is_in_app(filename)
    if entry["in_app"]:
        rel = relative_path(filename)
        if rel:
            entry["path"] = rel
    context_line = _line(filename, lineno)
    if context_line is not None:
        entry["context_line"] = context_line
        entry["pre_context"] = [x for x in (_line(filename, n) for n in range(max(1, lineno - CONTEXT_LINES), lineno)) if x is not None]
        entry["post_context"] = [x for x in (_line(filename, n) for n in range(lineno + 1, lineno + 1 + CONTEXT_LINES)) if x is not None]
    return entry


Segment = Tuple[List[Dict[str, Any]], List[Optional[types.FrameType]]]


def describe(entries: List[Entry]) -> Segment:
    """Frame dicts for ``entries`` (outermost first) and the parallel frame objects (None for the
    ``omitted`` marker inserted when there are more than 64 frames)."""
    raw = list(entries)
    omitted = 0
    if len(raw) > MAX_FRAMES:
        omitted = len(raw) - KEEP_OUTER - KEEP_INNER
        raw = raw[:KEEP_OUTER] + raw[-KEEP_INNER:]
    checked: set = set()
    dicts = [_frame_entry(f, ln, li, checked) for (f, ln, li) in raw]
    objs: List[Optional[types.FrameType]] = [f for (f, _ln, _li) in raw]
    if omitted:
        dicts.insert(KEEP_OUTER, {"function": "", "file": "", "line": 0, "in_app": False, "omitted": omitted})
        objs.insert(KEEP_OUTER, None)
    return dicts, objs


def attach_locals(segments: List[Segment], capture_locals: Optional[bool] = None) -> None:
    """Adds ``locals`` to up to 5 innermost in-app frames, taking them round-robin from the newest
    segment (the recorded exception) to the oldest chained cause, innermost first."""
    want = _locals_enabled if capture_locals is None else capture_locals
    if not want or not segments or not _bucket.take():
        return
    queues: List[List[int]] = []
    for dicts, _objs in segments:
        queues.append([i for i in range(len(dicts) - 1, -1, -1) if dicts[i].get("in_app")])
    taken = 0
    done: set = set()
    while taken < LOCALS_FRAMES and any(queues):
        for si in range(len(segments) - 1, -1, -1):
            if taken >= LOCALS_FRAMES:
                break
            if not queues[si]:
                continue
            i = queues[si].pop(0)
            dicts, objs = segments[si]
            frame = objs[i]
            if frame is None:
                continue
            if id(frame) in done:
                continue
            done.add(id(frame))
            dicts[i]["locals"] = frame_locals(frame)
            taken += 1


def build(entries: List[Entry], capture_locals: Optional[bool] = None) -> List[Dict[str, Any]]:
    """Frame dicts for one traceback (outermost first) with locals for the innermost in-app frames."""
    segment = describe(entries)
    attach_locals([segment], capture_locals)
    return segment[0]


def _shrink(frames: List[Dict[str, Any]], level: int) -> List[Dict[str, Any]]:
    out = []
    n = len(frames)
    for i, f in enumerate(frames):
        f = dict(f)
        inner = n - i
        if level >= 1 and "locals" in f:
            f["locals"] = {k: _cut(v, 80) for k, v in f["locals"].items()}
        if level >= 2 and "locals" in f and inner > 2:
            del f["locals"]
        if level >= 3:
            f.pop("locals", None)
        if level >= 4:
            if "pre_context" in f:
                f["pre_context"] = f["pre_context"][-1:]
            if "post_context" in f:
                f["post_context"] = f["post_context"][:1]
        if level >= 5:
            f.pop("pre_context", None)
            f.pop("post_context", None)
            if "context_line" in f:
                f["context_line"] = _cut(f["context_line"], 120)
        out.append(f)
    if level >= 6:
        last_marker = max((i for i, f in enumerate(out) if f.get("chained")), default=-1)
        if last_marker >= 0:
            out = out[last_marker + 1 :]
        keep = 20 if level == 6 else 8
        if len(out) > keep:
            hidden = len(out) - keep
            for f in out[: len(out) - keep]:
                hidden += int(f.get("omitted") or 0)
            out = [{"function": "", "file": "", "line": 0, "in_app": False, "omitted": hidden}] + [f for f in out[-keep:] if not f.get("omitted")]
    return out


def to_json(frames: List[Dict[str, Any]], budget: int = MAX_JSON) -> Optional[str]:
    """Serializes ``frames``, shrinking them until the JSON is under 24 KB (UTF-8) and, escaped as a
    JSON string value, within ``budget`` characters (the server measures attribute maps that way)."""
    if not frames:
        return None
    for level in range(0, 8):
        candidate = frames if level == 0 else _shrink(frames, level)
        text = json.dumps(candidate, separators=(",", ":"), ensure_ascii=False)
        if len(text.encode("utf-8", "replace")) < MAX_JSON and len(json.dumps(text, ensure_ascii=False)) <= budget:
            return text
    return None
