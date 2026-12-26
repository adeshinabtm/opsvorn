"""The live debugger: log points and metric points in a running process, without a deploy.

People add a point to a line of code in Opsvorn. A thread of the SDK asks for the points of this
service, finds their lines in the loaded code and has the interpreter report when one of them starts
(``sys.monitoring``, Python 3.12). The callback reads the variables that the point needs and queues a
message or metric point, and the application goes on. All other lines run at full speed.

The callback runs in the application's threads. It takes no locks, waits for nothing, runs none of
the application's code (see ``probe_values``), and leaves a line alone for a while when it is busy.
"""

from __future__ import annotations

import dis
import gc
import inspect
import json
import linecache
import os
import re
import secrets
import sys
import threading
import time
import types
from collections import deque
from typing import Any, Deque, Dict, Iterator, List, Optional, Set, Tuple
from urllib.parse import urlencode

from . import _log, context, frames, probe_values
from .config import DEFAULT_REDACT
from .probe_values import MISSING, REDACTED, Hidden, ProbeError, Recorder, Scope
from .version import __version__

POLL_SECONDS = 5.0
TICK_SECONDS = 1.0
RETRY_SECONDS = 10.0
# A point runs at most 300 times and writes at most 50 messages per second, one of them with variables.
MAX_RUNS = 300
MAX_MESSAGES = 50
MAX_REST = 15.0
MAX_QUEUE = 500
MAX_FRAMES = 100
MAX_MESSAGE = 8000
_BATCH = 50

_monitoring: Any = getattr(sys, "monitoring", None)
_DISABLE: Any = getattr(_monitoring, "DISABLE", None)
# Frames of these packages in an exception mean that reading a value failed.
_OWN_PACKAGES = frozenset((__name__.split(".")[0], "werkzeug", "django", "numpy", "pytz", "dateutil", "pendulum", "psycopg2", "arrow"))

_SDK_FILES = os.path.join(frames._SDK_DIR, "")
_shown: Dict[str, str] = {}
_lock = threading.Lock()
_debugger: Optional["Debugger"] = None


def start(config: Any, exporter: Any) -> Optional["Debugger"]:
    """Starts asking for points (idempotent); ``exporter`` provides headers and fork hooks."""
    global _debugger
    with _lock:
        if _debugger is not None:
            return _debugger
        d = Debugger(config, exporter._headers)
        _debugger = d
        d.start()
        exporter.on_fork.append(d.after_fork)
        exporter.on_exit.append(stop)
        return d


def stop(timeout: Optional[float] = None) -> None:
    """Removes all points and sends what they recorded, waiting up to ``timeout`` seconds."""
    global _debugger
    with _lock:
        d, _debugger = _debugger, None
    if d is not None:
        d.stop(min(1.0, float(d.config.shutdown_timeout) / 2) if timeout is None else timeout)


def unsupported() -> Optional[str]:
    if _monitoring is not None:
        return None
    version = "Python %d.%d.%d" % sys.version_info[:3]
    if sys.implementation.name != "cpython":
        version = "%s (%s)" % (sys.implementation.name, version)
    return "Probes need Python 3.12 or newer; this process runs %s" % version


# --------------------------------------------------------------------------------------- finding code


def _name_of(path: str) -> str:
    return re.split(r"[/\\]", path)[-1].rsplit(".", 1)[0]


def loaded_code(names: Set[str]) -> Dict[str, List[types.CodeType]]:
    """The code of functions in memory and of running modules, by file, for files with these names
    (without ending)."""
    todo: List[Any] = []
    for running in list(sys._current_frames().values()):
        frame: Any = running
        while frame is not None:
            todo.append(frame.f_code)
            frame = frame.f_back
    modules = []
    for module in list(sys.modules.values()):
        fields = probe_values._instance_dict(module)
        file = dict.get(fields, "__file__") if fields is not None else None
        if type(file) is str and _name_of(file) in names:
            modules.append(fields)
    if modules or any(_name_of(c.co_filename) in names for c in todo):
        todo.extend([o.__code__ for o in gc.get_objects() if type(o) is types.FunctionType])
        if gc.get_freeze_count() > 0:
            todo.extend(_below(modules))
    found: Dict[str, List[types.CodeType]] = {}
    seen: Set[int] = set()
    while todo:
        code = todo.pop()
        if id(code) in seen:
            continue
        seen.add(id(code))
        file = code.co_filename
        if _name_of(file) not in names or file.startswith(_SDK_FILES):
            continue
        found.setdefault(file, []).append(code)
        todo.extend(c for c in code.co_consts if type(c) is types.CodeType)
    return found


def _small(o: Any) -> bool:
    for kind in (dict, list, tuple):
        if issubclass(type(o), kind):
            return kind.__len__(o) <= 5000
    return True


def _below(modules: List[Any], limit: int = 300_000) -> Iterator[types.CodeType]:
    """The functions below some modules; ``gc.freeze()`` keeps them out of ``gc.get_objects()``."""
    others = {id(probe_values._instance_dict(m)) for m in list(sys.modules.values())}
    follow = (type, dict, tuple, list, staticmethod, classmethod, property, types.CellType, types.FunctionType, types.MethodType)
    seen = {id(m) for m in modules}
    todo = list(modules)
    while todo and len(seen) < limit:
        batch, todo = todo[:1000], todo[1000:]
        for o in gc.get_referents(*batch):
            if id(o) in seen or id(o) in others or not issubclass(type(o), follow) or not _small(o):
                continue
            seen.add(id(o))
            todo.append(o)
            if type(o) is types.FunctionType:
                yield o.__code__


def _parts(path: str) -> List[str]:
    return [p for p in re.split(r"[/\\]+", path) if p and p != "."]


def matches(file: str, wanted: str) -> int:
    """How well a loaded file fits the path of a point: 0 not at all, more when it is the whole path,
    less for files of libraries."""
    ends, parts = _parts(wanted), _parts(file)
    if not ends or len(ends) > len(parts) or parts[-len(ends):] != ends:
        return 0
    whole = len(ends) == len(parts) or ends == _parts(shown(file))
    return (4 if whole else 3) - (0 if frames.is_in_app(file) else 2)


def shown(file: str) -> str:
    """The path as people know it: from the repository, the working directory or an import path."""
    known = _shown.get(file)
    if known is None:
        if len(_shown) > 4096:
            _shown.clear()
        known = _shown[file] = _shorten(file)
    return known


def _shorten(file: str) -> str:
    relative = frames.relative_path(file)
    if relative:
        return relative
    full = os.path.abspath(file)
    for base in [os.getcwd(), *sorted((p for p in sys.path if type(p) is str and p), key=len, reverse=True)]:
        start_of = os.path.join(os.path.abspath(base), "")
        if full.startswith(start_of) and len(start_of) > 1:
            return full[len(start_of):].replace(os.sep, "/")
    return full.replace(os.sep, "/")


def _source(file: str, line: int) -> List[Dict[str, Any]]:
    lines = linecache.getlines(file)
    return [{"line": n, "text": lines[n - 1].rstrip()[:200]} for n in range(max(1, line - 5), min(len(lines), line + 5) + 1)]


# --------------------------------------------------------------------------------------- finding lines


def _base_name(op: str) -> str:
    return "_".join(op.split("_")[:2])


class Body:
    """The lines of one code object and where their statements start.

    The interpreter reports a line whenever it comes back to it, for example after each argument of
    a call that spans several lines. A statement starts at the first instruction of its line and at
    the copies that the compiler makes of it, for ``while`` and ``finally``.
    """

    def __init__(self, code: types.CodeType) -> None:
        self.code = code
        self.first = code.co_firstlineno
        self.lines: Dict[int, Set[int]] = {}
        resume, extended = dis.opmap["RESUME"], dis.opmap["EXTENDED_ARG"]
        raw = code.co_code
        first: Dict[int, Any] = {}
        started = False
        begin: Optional[int] = None
        for i, position in enumerate(code.co_positions()):
            op = raw[2 * i]
            if op == extended:
                begin = i if begin is None else begin
                continue
            at, begin = i if begin is None else begin, None
            if op == 0:
                continue
            if not started:
                started = op == resume
                continue
            line = position[0]
            if line is None:
                continue
            sign = (position, _base_name(dis.opname[op]))
            if first.setdefault(line, sign) == sign:
                self.lines.setdefault(line, set()).add(2 * at)
        self.last = max(self.lines, default=self.first)

    @property
    def is_function(self) -> bool:
        return bool(self.code.co_flags & inspect.CO_OPTIMIZED)

    @property
    def named(self) -> bool:
        return self.is_function and not self.code.co_name.startswith("<")

    def begins(self) -> int:
        """The first line of the body, below decorators, arguments and docstring."""
        return min(self.lines, default=self.first)


def _reaches(code: types.CodeType, line: int) -> bool:
    return code.co_firstlineno <= line <= max((n for _, _, n in code.co_lines() if n), default=0)


def choose(codes: List[types.CodeType], line: int, name: str) -> Tuple[Body, int]:
    """The code and line where a point on ``line`` goes; raises ProbeError when there is none."""
    inside = [Body(c) for c in codes if _reaches(c, line)]
    functions = sorted((b for b in inside if b.is_function), key=lambda b: (b.first, -b.last, len(b.code.co_qualname)))  # type: ignore[attr-defined]
    named = [b for b in functions if b.named]
    if named and (line < named[-1].begins() or line == named[-1].first):
        return named[-1], named[-1].begins()
    for b in functions:
        if line in b.lines:
            return b, line
    if functions:
        b = functions[-1]
        return b, min((n for n in b.lines if n > line), default=b.last)
    for b in inside:
        if line in b.lines:
            return b, line
    text = linecache.getline(codes[0].co_filename, line).strip()
    if text and not text.startswith("#"):
        raise ProbeError("line %d of %s is outside of any function, it runs only once, when the file is loaded" % (line, name))
    below = sorted((c for c in codes if c.co_firstlineno > line and not c.co_name.startswith("<")), key=lambda c: c.co_firstlineno)
    for b in map(Body, below):
        if b.is_function and b.lines:
            return b, b.begins()
    raise ProbeError("%s has no code in line %d or below" % (name, line))


# ---------------------------------------------------------------------------------------------- points


class _Point:
    """A probe of the server in this process."""

    def __init__(self, probe: Dict[str, Any]) -> None:
        self.id: str = probe["id"]
        self.revision: int = probe["revision"]
        self.file: str = probe["file"]
        self.line: int = probe["line"]
        self.condition: Any = probe.get("condition")
        self.message: List[Any] = probe.get("message") or []
        self.capture = bool(probe.get("capture"))
        self.metric: Optional[Dict[str, Any]] = probe.get("metric")
        self.expires = float(probe["expiresAt"]) / 1000
        self.placed: Dict[str, Any] = {"state": "waiting"}
        self.codes: List[types.CodeType] = []
        self.reset()

    def reset(self) -> None:
        self.hits = 0
        self.dropped = 0
        self.wrong_condition: Optional[str] = None
        self.wrong_message: Optional[str] = None
        self.window = 0.0
        self.runs = 0
        self.messages = 0
        self.busy = False
        self.rest = 0.0
        self.until = 0.0
        self.captured = 0.0

    def status(self) -> Dict[str, Any]:
        out = {"id": self.id, "revision": self.revision, **self.placed, "hits": self.hits, "dropped": self.dropped}
        if self.placed["state"] == "installed":
            wrong = self.wrong_condition or self.wrong_message
            if wrong:
                out.update(state="error", message=wrong[:1000])
            elif self.rest:
                out["state"] = "sampled"
        return out


class _Place:
    """The points on one line, and the instructions with which it starts."""

    __slots__ = ("starts", "points")

    def __init__(self, starts: Set[int]) -> None:
        self.starts = starts
        self.points: Tuple[_Point, ...] = ()


class _Spot:
    """What is watched in one code object. The reference keeps its id from being used again."""

    __slots__ = ("code", "lines", "begin")

    def __init__(self, code: types.CodeType) -> None:
        self.code = code
        self.lines: Dict[int, _Place] = {}
        self.begin: Optional[_Place] = None


class Debugger:
    def __init__(self, config: Any, headers: Dict[str, str]) -> None:
        self.config = config
        self.headers = {k: v for k, v in headers.items() if k.lower() not in ("content-type", "content-encoding")}
        # The usual pattern is made for local variables of errors and would hide things like cache_key.
        names = frozenset(filter(None, map(probe_values.plain_name, config.debugger_redacted_names)))
        self.hidden = Hidden(names, None if config.redact == DEFAULT_REDACT else config.redact)
        self.points: Dict[Tuple[str, int], _Point] = {}
        self.spots: Dict[int, _Spot] = {}
        self.tool: Optional[int] = None
        self.stopped = False
        probe_values.prepare()
        self._new_runtime_state()

    def _new_runtime_state(self) -> None:
        from .exporter import Transport

        self.transport = Transport(self.config.endpoint, self.headers, float(self.config.export_timeout))
        self.identity: Dict[str, Any] = {"service": self.config.service, "language": "python"}
        for key, value in (("env", self.config.env), ("version", self.config.version), ("host", self.config.hostname)):
            if value:
                self.identity[key] = value
        self.identity["instance"] = "%d-%s" % (os.getpid(), secrets.token_hex(4))
        self.records: Deque[Dict[str, Any]] = deque()
        self.numbers: Deque[Tuple[str, str, float]] = deque(maxlen=20_000)
        self._wake = threading.Event()
        self._etag: Optional[str] = None
        self._reported = ""
        self._counted = ""
        self._report_at = 0.0
        self._send_at = 0.0
        self._modules: Any = None
        self._searched = 0.0
        self._search_every = 0.0

    # ------------------------------------------------------------------------------ lifecycle

    def start(self) -> None:
        self._thread: Optional[threading.Thread] = context.internal_thread(self._run, "opsvorn-debugger")
        self._thread.start()

    def stop(self, timeout: float) -> None:
        self.stopped = True
        self._wake.set()
        if self._thread is not None and self._thread is not threading.current_thread():
            self._thread.join(max(0.0, timeout))

    def after_fork(self) -> None:
        """The child keeps the points in its code but has no thread and starts counting anew."""
        global _lock
        _lock = threading.Lock()
        if self.stopped or _debugger is not self:
            return
        self._thread = None
        for p in self.points.values():
            p.reset()
        self._new_runtime_state()
        context.forget_threads({threading.get_ident()})
        self.start()

    def _run(self) -> None:
        """Only this thread changes points and what is watched; ``stop`` leaves that to it, too."""
        poll_at = 0.0
        while not self.stopped:
            try:
                now = time.monotonic()
                if now >= poll_at:
                    poll_at = now + RETRY_SECONDS
                    poll_at = now + self._poll()
                self._tend(time.monotonic())
                self._send()
            except Exception as e:
                _log.debug("live debugger: %r" % (e,))
            wait = poll_at - time.monotonic()
            self._wake.wait(max(0.05, min(wait, TICK_SECONDS) if self.points else wait))
        try:
            self._uninstall()
            self._send(last=True)
        except Exception as e:
            _log.debug("live debugger: %r" % (e,))

    # --------------------------------------------------------------------------- the server's side

    def _poll(self) -> float:
        """Asks which points to have; returns the seconds until the next time."""
        query = urlencode({**self.identity, "sdk_version": __version__})
        headers = {"if-none-match": self._etag} if self._etag else None
        try:
            status, answer, data = self.transport.request("GET", "/v1/debugger/probes?" + query, None, headers)
        except Exception as e:
            _log.debug("live debugger: asking for probes failed: %r" % (e,))
            return 30.0
        if status == 304:
            return POLL_SECONDS
        if status in (401, 403):
            return 300.0
        if status == 200:
            try:
                probes = json.loads(data)["probes"]
                self._apply([p for p in probes if all(p.get(k) for k in ("id", "revision", "file", "line", "expiresAt"))])
                self._etag = answer.get("etag")
                return POLL_SECONDS
            except (ValueError, KeyError, TypeError, AttributeError):
                status = 404
        if status == 404:
            # An older server, or something else that answers at this address.
            self._etag = None
            self._apply([])
            return 300.0
        return 30.0

    def _apply(self, probes: List[Dict[str, Any]]) -> None:
        wanted = {(p["id"], p["revision"]): p for p in probes}
        for key in [k for k in self.points if k not in wanted]:
            self._remove(key)
        new = [k for k in wanted if k not in self.points]
        if not new:
            return
        why = unsupported()
        for key in new:
            self.points[key] = _Point(wanted[key])
            if why:
                self.points[key].placed = {"state": "error", "message": why}
        if not why:
            self._search_every = 0.0

    def _request(self, what: str, body: Dict[str, Any]) -> bool:
        """Sends something; False when it is worth trying again."""
        data = json.dumps({**self.identity, **body}, separators=(",", ":"), ensure_ascii=False).encode("utf-8", "replace")
        try:
            status = self.transport.request("POST", "/v1/debugger/" + what, data, {"content-type": "application/json"})[0]
        except Exception as e:
            _log.debug("live debugger: sending %s failed: %r" % (what, e))
            return False
        if status >= 300:
            _log.debug("live debugger: sending %s failed: HTTP %d" % (what, status))
        return status < 500 and status != 429

    def _send(self, last: bool = False) -> None:
        from . import metrics

        while self.numbers:
            kind, name, value = self.numbers.popleft()
            getattr(metrics, kind if kind in ("count", "gauge") else "distribution")(name, value)
        now = time.monotonic()
        if now < self._send_at and not last:
            return
        while self.records:
            batch = [self.records.popleft() for _ in range(min(_BATCH, len(self.records)))]
            if not self._request("snapshots", {"snapshots": batch}):
                self.records.extendleft(reversed(batch))
                self._send_at = now + RETRY_SECONDS
                return
        if not self.points or last:
            return
        probes = [p.status() for p in self.points.values()]
        states = repr([[p.get(k) for k in ("id", "revision", "state", "message", "file", "line")] for p in probes])
        counts = repr([(p["hits"], p["dropped"]) for p in probes])
        if states != self._reported or (counts != self._counted and now >= self._report_at):
            if self._request("status", {"probes": probes[:100]}):
                self._reported, self._counted = states, counts
                self._report_at = now + POLL_SECONDS
            else:
                self._send_at = now + RETRY_SECONDS

    # -------------------------------------------------------------------------------- installing

    def _tend(self, now: float) -> None:
        """Ends points whose time is over, wakes those that rested and looks for code that waits."""
        for key in [k for k, p in self.points.items() if p.expires <= time.time()]:
            self._remove(key)
        for p in list(self.points.values()):
            if p.until and now >= p.until:
                p.until = 0.0
                for code in p.codes:
                    self._watch(self.spots.get(id(code)))
            elif p.rest and now - p.window > 5.0:
                p.rest, p.busy = 0.0, False
        if not self.points or unsupported():
            return
        # Installed points are looked for again, too: a module can be loaded a second time.
        modules = (len(sys.modules), next(reversed(sys.modules), None))
        waiting = any(p.placed["state"] == "waiting" for p in self.points.values())
        age = now - self._searched
        if modules != self._modules and (waiting or age >= 10.0):
            self._search_every = 0.0
        elif not waiting:
            return
        if age >= self._search_every:
            self._modules = modules
            self._search()
            self._searched = time.monotonic()
            # Soon again at first: a module is in sys.modules before its code has run.
            self._search_every = min(60.0, self._search_every * 2 or 1.0)

    def _search(self) -> None:
        code = loaded_code({_name_of(p.file) for p in self.points.values()})
        for p in list(self.points.values()):
            try:
                self._place(p, code)
            except ProbeError as e:
                if not p.codes:
                    p.placed = {"state": "error", "message": str(e)}

    def _place(self, p: _Point, code: Dict[str, List[types.CodeType]]) -> None:
        ranks = {file: matches(file, p.file) for file in code}
        best = max(ranks.values(), default=0)
        if best == 0:
            return
        files = {os.path.abspath(f): f for f, rank in ranks.items() if rank == best}
        if len(files) > 1:
            names = sorted(shown(f) for f in files.values())
            some = ", ".join(names[:3]) + (", …" if len(names) > 3 else "")
            raise ProbeError("%d files are called %s: %s. Give more of the path" % (len(files), p.file, some))
        path = next(iter(files))
        codes = [c for file, found in code.items() if os.path.abspath(file) == path for c in found]
        linecache.checkcache(path)
        body, line = choose(codes, p.line, shown(path))
        first = p.placed["state"] != "installed"
        # A module that was loaded again has the same function in several code objects.
        for c in codes:
            if not any(c is known for known in p.codes):
                if c.co_qualname == body.code.co_qualname and c.co_firstlineno == body.first:  # type: ignore[attr-defined]
                    self._install(p, Body(c), line)
        if not p.codes:
            raise ProbeError("%s has no code in line %d or below" % (shown(path), p.line))
        if first:
            p.placed = {"state": "installed", "file": shown(path), "line": line, "source": _source(path, line)}

    def _install(self, p: _Point, body: Body, line: int) -> None:
        if self.tool is None:
            self.tool = self._take_tool()
        starts = body.lines.get(line)
        if starts is None:
            return
        spot = self.spots.get(id(body.code)) or _Spot(body.code)
        if line == body.first and body.is_function:
            # The body is on the line of the def: Python 3.13 reports only that the function starts.
            place = spot.begin = spot.begin or _Place(starts)
        else:
            place = spot.lines.setdefault(line, _Place(starts))
        # The code is noted last: a process forked before that installs the point again.
        if p not in place.points:
            place.points += (p,)
        self.spots[id(body.code)] = spot
        self._watch(spot)
        p.codes.append(body.code)

    def _take_tool(self) -> int:
        for tool in (4, 3):
            if _monitoring.get_tool(tool) is None:
                try:
                    _monitoring.use_tool_id(tool, "opsvorn")
                except ValueError:
                    continue
                _monitoring.register_callback(tool, _monitoring.events.LINE, self._on_line)
                _monitoring.register_callback(tool, _monitoring.events.PY_START, self._on_start)
                return tool
        raise ProbeError("other tools in this process use all places that Python has for debuggers")

    def _watch(self, spot: Optional[_Spot]) -> None:
        """Turns the reports of a code object on, also for lines that were left alone."""
        if spot is None or self.tool is None:
            return
        events = _monitoring.events
        _monitoring.set_local_events(self.tool, spot.code, 0)
        _monitoring.set_local_events(self.tool, spot.code, (events.LINE if spot.lines else 0) | (events.PY_START if spot.begin else 0))

    def _remove(self, key: Tuple[str, int]) -> None:
        p = self.points.pop(key)
        for code in p.codes:
            spot = self.spots.get(id(code))
            if spot is None:
                continue
            for place in [*spot.lines.values(), *([spot.begin] if spot.begin else [])]:
                place.points = tuple(x for x in place.points if x is not p)
            spot.lines = {line: place for line, place in spot.lines.items() if place.points}
            if spot.begin is not None and not spot.begin.points:
                spot.begin = None
            self._watch(spot)
            if not spot.lines and spot.begin is None:
                del self.spots[id(code)]
        p.codes = []

    def _uninstall(self) -> None:
        tool, self.tool = self.tool, None
        if tool is None:
            return
        spots, self.spots = self.spots, {}
        for spot in spots.values():
            _monitoring.set_local_events(tool, spot.code, 0)
        _monitoring.register_callback(tool, _monitoring.events.LINE, None)
        _monitoring.register_callback(tool, _monitoring.events.PY_START, None)
        _monitoring.free_tool_id(tool)

    # ------------------------------------------------------------- in the application's threads

    def _on_line(self, code: types.CodeType, line: int) -> Any:
        spot = self.spots.get(id(code))
        place = spot.lines.get(line) if spot is not None else None
        if place is None or self.stopped:
            return _DISABLE
        frame = sys._getframe(1)
        return self._arrive(place, frame) if frame.f_lasti in place.starts else _DISABLE

    def _on_start(self, code: types.CodeType, offset: int) -> Any:
        spot = self.spots.get(id(code))
        place = spot.begin if spot is not None else None
        return self._arrive(place, sys._getframe(1)) if place is not None and not self.stopped else _DISABLE

    def _arrive(self, place: _Place, frame: Any) -> Any:
        now = time.monotonic()
        rest = True
        for p in place.points:
            if now < p.until:
                continue
            try:
                rest = self._pass(p, frame, now) and rest
            except Exception as e:
                if _from_application(e):
                    raise
                p.wrong_message = "%s: %s" % (type(e).__name__, str(e)[:200])
                rest = False
        return _DISABLE if rest else None

    def _pass(self, p: _Point, frame: Any, now: float) -> bool:
        """Runs a point; True when it leaves the line alone for a while."""
        if now - p.window >= 1.0:
            if not p.busy:
                p.rest = 0.0
            p.window, p.runs, p.messages, p.busy = now, 0, 0, False
        p.runs += 1
        if p.runs > MAX_RUNS:
            p.busy = True
            p.rest = min(MAX_REST, p.rest * 2 or 1.0)
            p.until = now + p.rest
            return True
        read = Scope(frame)
        hidden = self.hidden
        if p.condition is not None:
            try:
                holds = probe_values.true(_visible(probe_values.evaluate(p.condition, read, hidden)))
            except ProbeError as e:
                p.wrong_condition = str(e)
                return False
            p.wrong_condition = None
            if not holds:
                return False
        p.hits += 1
        if p.metric is not None:
            self._measure(p, p.metric, read)
        elif p.messages >= MAX_MESSAGES or len(self.records) >= MAX_QUEUE:
            p.dropped += 1
        else:
            p.messages += 1
            self._write(p, read, now)
        return False

    def _measure(self, p: _Point, metric: Dict[str, Any], read: Scope) -> None:
        value: Any = 1
        if metric.get("value") is not None:
            try:
                value = probe_values.plain(_visible(probe_values.evaluate(metric["value"], read, self.hidden)))
                if value is not None and (type(value) not in (bool, int, float) or value != value or abs(value) == float("inf")):
                    raise ProbeError("the value of the metric isn’t a number")
            except ProbeError as e:
                p.wrong_message = str(e)
                return
        p.wrong_message = None
        if value is not None:
            self.numbers.append((metric["type"], metric["name"], value))

    def _write(self, p: _Point, read: Scope, now: float) -> None:
        wrong: Optional[str] = None
        text: List[str] = []
        for part in p.message:
            if type(part) is str:
                text.append(part)
                continue
            try:
                text.append(probe_values.display(probe_values.evaluate(part, read, self.hidden), self.hidden))
            except ProbeError as e:
                wrong = wrong or str(e)
                text.append("‹?›")
        p.wrong_message = wrong
        record: Dict[str, Any] = {"probe": p.id, "at": int(time.time() * 1000), "message": "".join(text)[:MAX_MESSAGE]}
        span = context.current_span_or_none()
        if span is not None:
            record["trace"], record["span"] = span.trace_id_hex, span.span_id_hex
        if p.capture and now - p.captured >= 1.0:
            p.captured = now
            recorder = Recorder(self.hidden)
            record["variables"] = {name[:100]: recorder.named(name, v, probe_values.MAX_DEPTH) for name, v in read.variables()}
            record["stack"] = _stack(read.frame)
        self.records.append(record)


def _visible(v: Any) -> Any:
    if v is REDACTED:
        raise ProbeError("a hidden value can’t be used in a calculation or condition")
    return v


def _from_application(e: BaseException) -> bool:
    """Whether a signal handler of the application raised this while a point was reading."""
    tb = e.__traceback__
    while tb is not None:
        name = dict.get(tb.tb_frame.f_globals, "__name__", MISSING)
        top = name.split(".")[0] if type(name) is str else ""
        if top not in _OWN_PACKAGES and top not in probe_values._STDLIB:
            return True
        tb = tb.tb_next
    return False


def _stack(frame: Any) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    while frame is not None and len(out) < MAX_FRAMES:
        code = frame.f_code
        file = code.co_filename
        if not file.startswith(_SDK_FILES):
            item = {"function": code.co_qualname, "file": shown(file), "line": frame.f_lineno or code.co_firstlineno}
            if not frames.is_in_app(file):
                item["library"] = True
            out.append(item)
        frame = frame.f_back
    return out
