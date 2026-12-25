"""Exception events: type, message, standard traceback text and structured frames.

The info is computed once per exception object (on first record) and cached on it, so every span
the exception passes through gets an identical ``exception`` event and the error groups into one
issue. The recorded stack includes the callers above the frame that caught the exception (as the
stack will look when it reaches the request handler), and leaves out the SDK's own wrapper frames.
"""

from __future__ import annotations

import json
import os
import sys
import traceback
import types
from typing import Any, Dict, List, Optional, Tuple

from . import _log
from . import frames as _frames

MAX_MESSAGE = 4096
MAX_STACK_CHARS = 30000
MAX_STACK_LINES = 380
HEAD_LINES = 12
MAX_PREFIX = 256
MAX_CHAIN = 4
# The server limits each attribute map to 64 KB measured as JSON; stay below it with room to spare.
EVENT_BUDGET = 60000

_INFO = "_opsvorn_exception_info"
_RECORDED = "_opsvorn_recorded"
_SPAN = "_opsvorn_span"
_SDK_DIR = os.path.normcase(os.path.dirname(os.path.abspath(__file__))) + os.sep


def type_name(exc_type: Any) -> str:
    """``module.QualName`` like the last line of a traceback (bare for builtins and ``__main__``)."""
    module = getattr(exc_type, "__module__", None)
    name = getattr(exc_type, "__qualname__", None) or getattr(exc_type, "__name__", None) or "Exception"
    if not isinstance(module, str) or module in ("builtins", "__main__", "exceptions"):
        return str(name)
    return "%s.%s" % (module, name)


def message_of(exc: BaseException) -> str:
    try:
        msg = str(exc)
    except Exception:
        msg = "<exception str() failed>"
    return msg if len(msg) <= MAX_MESSAGE else msg[: MAX_MESSAGE - 1] + "\u2026"


def _is_sdk(filename: str) -> bool:
    try:
        return os.path.normcase(os.path.abspath(filename)).startswith(_SDK_DIR)
    except Exception:
        return False


def _state(exc: BaseException) -> Optional[Dict[str, Any]]:
    try:
        d = exc.__dict__
        return d if isinstance(d, dict) else None
    except Exception:
        return None


def mark_recorded(exc: BaseException) -> None:
    d = _state(exc)
    if d is not None:
        d[_RECORDED] = True


def was_recorded(exc: BaseException) -> bool:
    d = _state(exc)
    return bool(d is not None and d.get(_RECORDED))


def remember_span(exc: BaseException, trace_id_hex: str, span_id_hex: str) -> None:
    """Notes the span that recorded ``exc`` (the last one wins: the request span it escaped from)."""
    d = _state(exc)
    if d is not None:
        d[_SPAN] = (trace_id_hex, span_id_hex)


def recorded_by(exc: BaseException) -> Optional[Tuple[str, str]]:
    """``(trace_id_hex, span_id_hex)`` of the span that recorded ``exc``, so a log written after
    the span ended (uvicorn's "Exception in ASGI application") still links to its trace."""
    d = _state(exc)
    ids = d.get(_SPAN) if d is not None else None
    return ids if isinstance(ids, tuple) else None


# ------------------------------------------------------------------------------------------ frames


def _on_current_stack(target: types.FrameType) -> bool:
    try:
        f: Optional[types.FrameType] = sys._getframe(1)
    except Exception:
        return False
    n = 0
    while f is not None and n < 2000:
        if f is target:
            return True
        f = f.f_back
        n += 1
    return False


def _tb_entries(exc: BaseException) -> List[_frames.Entry]:
    out: List[_frames.Entry] = []
    tb = exc.__traceback__
    while tb is not None:
        out.append((tb.tb_frame, tb.tb_lineno or 0, getattr(tb, "tb_lasti", -1)))
        tb = tb.tb_next
    return out


def _without_sdk(entries: List[_frames.Entry]) -> List[_frames.Entry]:
    kept = [e for e in entries if not _is_sdk(e[0].f_code.co_filename)]
    return kept or entries


def _entries(exc: BaseException) -> Tuple[List[_frames.Entry], List[Tuple[types.FrameType, int]]]:
    """Traceback frames prefixed by the callers of the frame handling ``exc`` (SDK frames removed).

    The callers are only added while that frame is still running on this thread (the exception is
    being handled now); they make the stack the same whichever span records the exception first.
    Returns ``(entries, prefix)`` where ``prefix`` are the caller ``(frame, lineno)`` pairs."""
    tb_entries = _tb_entries(exc)
    prefix: List[_frames.Entry] = []
    if tb_entries and _on_current_stack(tb_entries[0][0]):
        f = tb_entries[0][0].f_back
        while f is not None and len(prefix) < MAX_PREFIX:
            prefix.append((f, f.f_lineno or 0, f.f_lasti))
            f = f.f_back
        prefix.reverse()
    kept = _without_sdk(prefix + tb_entries)
    kept_prefix = [(e[0], e[1]) for e in prefix if not _is_sdk(e[0].f_code.co_filename)]
    return kept, kept_prefix


def _chain(exc: BaseException) -> List[Tuple[BaseException, Optional[str]]]:
    """``[(exc, None), (its cause, "cause"|"context"), ...]`` newest first, as Python prints them."""
    out: List[Tuple[BaseException, Optional[str]]] = [(exc, None)]
    seen = {id(exc)}
    cur = exc
    while len(out) < MAX_CHAIN:
        if cur.__cause__ is not None:
            nxt, kind = cur.__cause__, "cause"
        elif cur.__context__ is not None and not cur.__suppress_context__:
            nxt, kind = cur.__context__, "context"
        else:
            break
        if id(nxt) in seen:
            break
        seen.add(id(nxt))
        out.append((nxt, kind))
        cur = nxt
    return out


def _filter_te(te: Any, seen: set) -> None:
    if te is None or id(te) in seen:
        return
    seen.add(id(te))
    stack = list(te.stack)
    kept = [fs for fs in stack if not _is_sdk(fs.filename)]
    if kept and len(kept) != len(stack):
        te.stack = traceback.StackSummary.from_list(kept)
    _filter_te(getattr(te, "__cause__", None), seen)
    _filter_te(getattr(te, "__context__", None), seen)
    for sub in getattr(te, "exceptions", None) or ():
        _filter_te(sub, seen)


def _limit_lines(text: str) -> str:
    """Keeps the head and the tail (where the exception was raised) within the line/char budget.

    Opsvorn parses at most 400 lines of a stack trace, so the innermost frames must stay in range."""
    lines = text.splitlines(True)
    if len(lines) <= MAX_STACK_LINES and len(text) <= MAX_STACK_CHARS:
        return text
    head = lines[:HEAD_LINES]
    tail: List[str] = []
    size = sum(len(x) for x in head) + 80
    for line in reversed(lines[HEAD_LINES:]):
        if len(tail) + len(head) + 1 >= MAX_STACK_LINES or size + len(line) > MAX_STACK_CHARS:
            break
        tail.append(line)
        size += len(line)
    tail.reverse()
    omitted = len(lines) - len(head) - len(tail)
    if omitted <= 0:
        return "".join(head + tail)[:MAX_STACK_CHARS]
    return "".join(head) + "  ... %d lines omitted ...\n" % omitted + "".join(tail)


def stack_text(exc: BaseException, prefix: Optional[List[Tuple[types.FrameType, int]]] = None) -> str:
    """Standard traceback text (chained causes included), with the caller frames prepended."""
    try:
        te = traceback.TracebackException(type(exc), exc, exc.__traceback__, limit=None, capture_locals=False)
        _filter_te(te, set())
        if prefix:
            pre = traceback.StackSummary.extract(iter(prefix), limit=None, lookup_lines=True)
            te.stack = traceback.StackSummary.from_list(list(pre) + list(te.stack))
        text = "".join(te.format())
    except Exception:
        try:
            text = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
        except Exception:
            text = "%s: %s\n" % (type_name(type(exc)), message_of(exc))
    return _limit_lines(text)


# ---------------------------------------------------------------------------------------- attributes


def _frames_for(exc: BaseException, entries: List[_frames.Entry]) -> List[Dict[str, Any]]:
    """Segments for the exception and its chained causes (oldest first, like the traceback text),
    each followed by a ``chained`` marker frame naming the exception that ended there."""
    chain = _chain(exc)
    segments: List[_frames.Segment] = []
    markers: List[Optional[Dict[str, Any]]] = []
    for i in range(len(chain) - 1, 0, -1):
        older, kind = chain[i]
        tb = _without_sdk(_tb_entries(older))
        if not tb:
            continue
        segments.append(_frames.describe(tb))
        markers.append({
            "function": "", "file": "", "line": 0, "in_app": False, "chained": kind,
            "exception": "%s: %s" % (type_name(type(older)), message_of(older)[:500]),
        })
    segments.append(_frames.describe(entries))
    markers.append(None)
    _frames.attach_locals(segments)
    out: List[Dict[str, Any]] = []
    for (dicts, _objs), marker in zip(segments, markers):
        out.extend(dicts)
        if marker is not None:
            out.append(marker)
    return out


def _compute(exc: BaseException) -> Dict[str, Any]:
    attrs: Dict[str, Any] = {
        "exception.type": type_name(type(exc)),
        "exception.message": message_of(exc),
    }
    if exc.__traceback__ is None:
        return attrs
    entries, prefix = _entries(exc)
    attrs["exception.stacktrace"] = stack_text(exc, prefix)
    try:
        frames = _frames_for(exc, entries)
        used = len(json.dumps(attrs, ensure_ascii=False)) + 200
        frames_json = _frames.to_json(frames, EVENT_BUDGET - used)
        if frames_json:
            attrs["opsvorn.exception.frames"] = frames_json
    except Exception:
        _log.exception("capturing exception frames failed")
    return attrs


def exception_attributes(exc: BaseException) -> Dict[str, Any]:
    """A copy of the ``exception.*`` and ``opsvorn.exception.frames`` attributes of ``exc``."""
    d = _state(exc)
    cached = d.get(_INFO) if d is not None else None
    if isinstance(cached, dict):
        return dict(cached)
    try:
        info = _compute(exc)
    except Exception:
        _log.exception("describing exception failed")
        info = {"exception.type": type_name(type(exc)), "exception.message": message_of(exc)}
    if d is not None and exc.__traceback__ is not None:
        d[_INFO] = info
    return dict(info)
